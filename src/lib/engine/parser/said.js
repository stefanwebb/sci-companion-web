// Said specs: the compiled 'look/door' strings a script matches the parsed sentence against. A spec is parsed
// into a tree of the same shape as the parser's tree, and the two trees are then compared.
//
// Ports ScummVM's engines/sci/parser/said.cpp function by function, with its names. ScummVM keeps the said
// tree and the token list in static variables; so does this module (nothing here is re-entrant, and every
// call of said() starts from scratch). `said()` takes the Vocabulary as its first argument, where ScummVM
// asks the engine for it.

import {
  VOCAB_TREE_NODES, SAID_FIRST, SAID_TERM, SAID_FULL_MATCH, SAID_NO_MATCH, SAID_PARTIAL_MATCH,
  kParseTreeWordNode, kParseTreeLeafNode, kParseTreeBranchNode, vocab_dump_parse_tree,
} from './vocabulary.js';
import { createParseTreeNodes } from './grammar.js';

/** @typedef {import('./grammar.js').ParseTreeNode} ParseTreeNode */

const MAX_SAID_TOKENS = 128;

let said_token = 0;
let said_tokens_nr = 0;
const said_tokens = new Int32Array(MAX_SAID_TOKENS);

let said_tree_pos = 0;
const SAID_TREE_START = 4; // Reserve space for the 4 top nodes

// enum SaidToken
const TOKEN_COMMA = 0xF000;
// const TOKEN_AMP = 0xF100;
const TOKEN_SLASH = 0xF200;
const TOKEN_PARENO = 0xF300;
const TOKEN_PARENC = 0xF400;
const TOKEN_BRACKETO = 0xF500;
const TOKEN_BRACKETC = 0xF600;
// const TOKEN_HASH = 0xF700;
const TOKEN_LT = 0xF800;
const TOKEN_GT = 0xF900;
const TOKEN_TERM = 0xFF00;

// enum SaidWord
const WORD_NONE = 0x0ffe;
const WORD_ANY = 0x0fff;

// TODO (ScummVM): maybe turn this into a proper n-ary tree instead of an
//   n-ary tree implemented in terms of a binary tree.
//   (Together with _parserNodes in Vocabulary)

/** @type {ParseTreeNode[]} */
const said_tree = createParseTreeNodes(VOCAB_TREE_NODES);

/** ScummVM's assert(): a failed one means a malformed tree, which would crash the original too. */
function assert(condition) {
  if (!condition) throw new Error('Parser: malformed tree while matching a said spec');
}

/** Thrown when a spec needs more nodes than the said tree has. */
class SaidTreeOverflow extends Error {}

function said_next_node() {
  if (!(said_tree_pos > 0 && said_tree_pos < VOCAB_TREE_NODES)) throw new SaidTreeOverflow();

  return said_tree[said_tree_pos++];
}

function said_leaf_node(pos, value) {
  pos.type = kParseTreeLeafNode;
  pos.value = value;
  pos.right = null;

  return pos;
}

function said_word_node(pos, value) {
  pos.type = kParseTreeWordNode;
  pos.value = value;
  pos.right = null;

  return pos;
}

function said_branch_node(pos, left, right) {
  pos.type = kParseTreeBranchNode;
  pos.left = left;
  pos.right = right;

  return pos;
}

function said_branch_attach_left(pos, left) {
  pos.type = kParseTreeBranchNode;
  pos.left = left;

  return pos;
}

function said_branch_attach_right(pos, right) {
  pos.type = kParseTreeBranchNode;
  pos.right = right;

  return pos;
}

/*
        pos
        / \
       .   \
            *
           / \
          /   0
         *
        / \
       /   \
      /   subtree
   major  /   \
         /     .
      minor

 . = unchanged child node
 * = new branch node
 0 = NULL child node. (Location for future siblings of the subtree)

*/

function said_attach_subtree(pos, major, minor, subtree) {
  // C++ evaluates the nested calls in an unspecified order; the nodes are taken outside-in here. Which node
  // of the array plays which part does not change the tree.
  const outer = said_next_node();
  const inner = said_next_node();
  const majorNode = said_next_node();
  const minorNode = said_next_node();

  said_branch_attach_right(pos,
    said_branch_node(outer,
      said_branch_node(inner,
        said_leaf_node(majorNode, major),
        said_branch_attach_left(subtree,
          said_leaf_node(minorNode, minor))),
      null));

  return true;
}

/*****************/
/**** Parsing ****/
/*****************/

function parseWord(parentNode) {
  const token = said_tokens[said_token];
  if (token & 0x8000) return false;

  said_token++;

  const newNode = said_word_node(said_next_node(), token);

  parentNode.right = newNode;

  return true;
}

/** @param {{value: boolean}} nonempty out-parameter */
function parsePart2(parentNode, nonempty) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  const newNode = said_branch_node(said_next_node(), null, null);

  nonempty.value = true;

  let found;

  found = parseSlash(newNode);

  if (found) {
    said_attach_subtree(parentNode, 0x142, 0x14a, newNode);

    return true;
  } else if (said_tokens[said_token] === TOKEN_BRACKETO) {
    said_token++;

    found = parsePart2(newNode, nonempty);

    if (found) {
      if (said_tokens[said_token] === TOKEN_BRACKETC) {
        said_token++;

        said_attach_subtree(parentNode, 0x152, 0x142, newNode);

        return true;
      }
    }
  }

  // CHECKME (ScummVM): this doesn't look right if the [] section matched partially
  // Should the below 'if' be an 'else if' ?

  if (said_tokens[said_token] === TOKEN_SLASH) {
    said_token++;

    nonempty.value = false;

    return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

/** @param {{value: boolean}} nonempty out-parameter */
function parsePart3(parentNode, nonempty) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  const newNode = said_branch_node(said_next_node(), null, null);

  let found;

  nonempty.value = true;

  found = parseSlash(newNode);

  if (found) {
    said_attach_subtree(parentNode, 0x143, 0x14a, newNode);

    return true;
  } else if (said_tokens[said_token] === TOKEN_BRACKETO) {
    said_token++;

    found = parsePart3(newNode, nonempty);

    if (found) {
      if (said_tokens[said_token] === TOKEN_BRACKETC) {
        said_token++;

        said_attach_subtree(parentNode, 0x152, 0x143, newNode);

        return true;
      }
    }
  }

  // CHECKME (ScummVM): this doesn't look right if the [] section matched partially
  // Should the below 'if' be an 'else if' ?

  if (said_tokens[said_token] === TOKEN_SLASH) {
    said_token++;

    nonempty.value = false;

    return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseSlash(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  if (said_tokens[said_token] === TOKEN_SLASH) {
    said_token++;

    const found = parseExpr(parentNode);

    if (found) return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseRef(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  let newNode = said_branch_node(said_next_node(), null, null);

  let newParent = parentNode;

  let found;

  if (said_tokens[said_token] === TOKEN_LT) {
    said_token++;

    found = parseList(newNode);

    if (found) {
      said_attach_subtree(newParent, 0x144, 0x14f, newNode);

      newParent = newParent.right;

      newNode = said_branch_node(said_next_node(), null, null);

      found = parseRef(newNode);

      if (found) {
        said_attach_subtree(newParent, 0x141, 0x144, newNode);
      }

      return true;
    }
  }

  // NB: This is not an "else if'.
  // If there is a "< [ ... ]", that is parsed as "< ..."

  if (said_tokens[said_token] === TOKEN_BRACKETO) {
    said_token++;

    found = parseRef(newNode);

    if (found) {
      if (said_tokens[said_token] === TOKEN_BRACKETC) {
        said_token++;

        said_attach_subtree(parentNode, 0x152, 0x144, newNode);

        return true;
      }
    }
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseComma(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  if (said_tokens[said_token] === TOKEN_COMMA) {
    said_token++;

    const found = parseList(parentNode);

    if (found) return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseListEntry(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  const newNode = said_branch_node(said_next_node(), null, null);

  let found;

  if (said_tokens[said_token] === TOKEN_BRACKETO) {
    said_token++;

    found = parseExpr(newNode);

    if (found) {
      if (said_tokens[said_token] === TOKEN_BRACKETC) {
        said_token++;

        said_attach_subtree(parentNode, 0x152, 0x14c, newNode);

        return true;
      }
    }
  } else if (said_tokens[said_token] === TOKEN_PARENO) {
    said_token++;

    found = parseExpr(newNode);

    if (found) {
      if (said_tokens[said_token] === TOKEN_PARENC) {
        said_token++;

        said_attach_subtree(parentNode, 0x141, 0x14c, newNode);

        return true;
      }
    }
  } else if (parseWord(newNode)) {
    said_attach_subtree(parentNode, 0x141, 0x153, newNode);

    return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseList(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  let found;

  let newParent = parentNode;

  found = parseListEntry(newParent);

  if (found) {
    newParent = newParent.right;

    found = parseComma(newParent);

    return true;
  }

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseExpr(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  const newNode = said_branch_node(said_next_node(), null, null);

  let ret = false;
  let found;

  let newParent = parentNode;

  found = parseList(newNode);

  if (found) {
    ret = true;

    said_attach_subtree(newParent, 0x141, 0x14F, newNode);

    newParent = newParent.right;
  }

  found = parseRef(newParent);

  if (found || ret) return true;

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function parseSpec(parentNode) {
  // Store current state for rolling back if we fail
  const curToken = said_token;
  const curTreePos = said_tree_pos;
  const curRightChild = parentNode.right;

  let newNode = said_branch_node(said_next_node(), null, null);

  let ret = false;

  let found;

  let newParent = parentNode;

  found = parseExpr(newNode);

  if (found) {
    // Sentence part 1 found
    said_attach_subtree(newParent, 0x141, 0x149, newNode);

    newParent = newParent.right;

    ret = true;
  }

  const nonempty = { value: false };

  found = parsePart2(newParent, nonempty);

  if (found) {
    ret = true;

    if (nonempty.value) { // non-empty part found
      newParent = newParent.right;
    }

    found = parsePart3(newParent, nonempty);

    if (found) {
      if (nonempty.value) newParent = newParent.right;
    }
  }

  if (said_tokens[said_token] === TOKEN_GT) {
    said_token++;

    newNode = said_branch_node(said_next_node(), null,
      said_leaf_node(said_next_node(), TOKEN_GT));

    said_attach_subtree(newParent, 0x14B, TOKEN_GT, newNode);
  }

  if (ret) return true;

  // Rollback
  said_token = curToken;
  said_tree_pos = curTreePos;
  parentNode.right = curRightChild;
  return false;
}

function buildSaidTree() {
  said_branch_node(said_tree[0], said_tree[1], said_tree[2]);
  said_leaf_node(said_tree[1], 0x141); // Magic number #1
  said_branch_node(said_tree[2], said_tree[3], null);
  said_leaf_node(said_tree[3], 0x13f); // Magic number #2

  said_tree_pos = SAID_TREE_START;

  const ret = parseSpec(said_tree[2]);

  if (!ret) return false;

  if (said_tokens[said_token] !== TOKEN_TERM) {
    // No terminator, so parse error.

    // Rollback
    said_tree[2].right = null;
    said_token = 0;
    said_tree_pos = SAID_TREE_START;
    return false;
  }

  return true;
}

/**
 * @param {Uint8Array} spec
 * @param {number} offset where the spec starts in `spec`
 * @param {?function(string): void} warn
 * @returns {number} 0 when the said tree was built, 1 on error
 */
function said_parse_spec(spec, offset, warn) {
  let nextitem;
  let pos = offset;

  said_token = 0;
  said_tokens_nr = 0;

  said_tree_pos = SAID_TREE_START;

  do {
    // Past the end of the data nothing can follow: the spec has no terminator.
    if (pos >= spec.length) {
      nextitem = -1;
      break;
    }
    nextitem = spec[pos++];
    if (nextitem < SAID_FIRST) said_tokens[said_tokens_nr++] = (nextitem << 8) | (spec[pos++] ?? 0);
    else said_tokens[said_tokens_nr++] = nextitem << 8; // SAID_LONG(nextitem)
  } while ((nextitem !== SAID_TERM) && (said_tokens_nr < MAX_SAID_TOKENS));

  if (nextitem !== SAID_TERM) {
    warn?.('SAID spec is too long');
    return 1;
  }

  let built;
  try {
    built = buildSaidTree();
  } catch (e) {
    if (!(e instanceof SaidTreeOverflow)) throw e;
    built = false;
  }

  if (!built) {
    warn?.('Error while parsing SAID spec');
    return 1;
  }

  return 0;
}

/**********************/
/**** Augmentation ****/
/**********************/

let dontclaim = false;

// enum ScanSaidType
const SCAN_SAID_AND = 0;
const SCAN_SAID_OR = 1;

function node_major(node) {
  assert(node.type === kParseTreeBranchNode);
  assert(node.left.type === kParseTreeLeafNode);
  return node.left.value;
}

function node_minor(node) {
  assert(node.type === kParseTreeBranchNode);
  assert(node.right.type === kParseTreeBranchNode);
  assert(node.right.left.type === kParseTreeLeafNode);
  return node.right.left.value;
}

function node_is_terminal(node) {
  return !!(node.right.right && node.right.right.type !== kParseTreeBranchNode);
}

function node_terminal_value(node) {
  assert(node_is_terminal(node));
  return node.right.right.value;
}

function matchTrees(parseT, saidT) {
  assert(parseT && saidT);

  const inParen = node_minor(saidT) === 0x14F || node_minor(saidT) === 0x150;
  const inBracket = node_major(saidT) === 0x152;

  let ret;

  if (node_major(parseT) !== 0x141 &&
      node_major(saidT) !== 0x141 && node_major(saidT) !== 0x152 &&
      node_major(saidT) !== node_major(parseT)) {
    ret = -1;
  }

  // parse major is 0x141 and/or
  // said major is 0x141/0x152 and/or
  // said major is parse major

  else if (node_is_terminal(saidT) && node_is_terminal(parseT)) {
    // both saidT and parseT are terminals

    const said_val = node_terminal_value(saidT);

    if (said_val === WORD_NONE) {
      ret = -1;
    } else if (said_val === WORD_ANY) {
      ret = 1;
    } else {
      ret = -1;

      // scan through the word group ids in the parse tree leaf to see if
      // one matches the word group in the said tree
      parseT = parseT.right.right;
      do {
        assert(parseT.type !== kParseTreeBranchNode);
        const parse_val = parseT.value;
        if (parse_val === WORD_ANY || parse_val === said_val) {
          ret = 1;
          break;
        }
        parseT = parseT.right;
      } while (parseT);
    }
  } else if (node_is_terminal(saidT) && !node_is_terminal(parseT)) {
    // saidT is a terminal, but parseT isn't

    if (node_major(parseT) === 0x141 ||
        node_major(parseT) === node_major(saidT)) {
      ret = scanParseChildren(parseT.right.right, saidT);
    } else {
      ret = 0;
    }
  } else if (node_is_terminal(parseT)) {
    // parseT is a terminal, but saidT isn't

    if (node_major(saidT) === 0x141 || node_major(saidT) === 0x152 ||
        node_major(saidT) === node_major(parseT)) {
      ret = scanSaidChildren(parseT, saidT.right.right,
        inParen ? SCAN_SAID_OR : SCAN_SAID_AND);
    } else {
      ret = 0;
    }
  } else if (node_major(saidT) !== 0x141 && node_major(saidT) !== 0x152 &&
             node_major(saidT) !== node_major(parseT)) {
    // parseT and saidT both aren't terminals
    // said major is not 0x141 or 0x152 or parse major

    ret = scanParseChildren(parseT.right.right, saidT);
  } else {
    // parseT and saidT are both not terminals,
    // said major 0x141 or 0x152 or equal to parse major

    ret = scanSaidChildren(parseT.right.right, saidT.right.right,
      inParen ? SCAN_SAID_OR : SCAN_SAID_AND);
  }

  if (inBracket && ret === 0) {
    // changing ret to 1 due to brackets
    ret = 1;
  }

  return ret;
}

function scanSaidChildren(parseT, saidT, type) {
  let ret = 1;

  assert(!(type === SCAN_SAID_OR && !saidT));

  while (saidT) {
    assert(saidT.type === kParseTreeBranchNode);

    const saidChild = saidT.left;
    assert(saidChild);

    if (node_major(saidChild) !== 0x145) {
      ret = scanParseChildren(parseT, saidChild);

      if (type === SCAN_SAID_AND && ret !== 1) break;

      if (type === SCAN_SAID_OR && ret === 1) break;
    }

    saidT = saidT.right;
  }

  return ret;
}

function scanParseChildren(parseT, saidT) {
  if (node_major(saidT) === 0x14B) {
    dontclaim = true;
    return 1;
  }

  const inParen = node_minor(saidT) === 0x14F || node_minor(saidT) === 0x150;
  const inBracket = node_major(saidT) === 0x152;

  let ret;

  // descend further down saidT before actually scanning parseT
  if ((node_major(saidT) === 0x141 || node_major(saidT) === 0x152) &&
      !node_is_terminal(saidT)) {
    ret = scanSaidChildren(parseT, saidT.right.right,
      inParen ? SCAN_SAID_OR : SCAN_SAID_AND);
  } else if (parseT && parseT.left.type === kParseTreeBranchNode) {
    ret = 0;
    let subresult = 0;

    while (parseT) {
      assert(parseT.type === kParseTreeBranchNode);

      const parseChild = parseT.left;
      assert(parseChild);

      if (node_major(parseChild) === node_major(saidT) ||
          node_major(parseChild) === 0x141) {
        subresult = matchTrees(parseChild, saidT);
      }

      if (subresult !== 0) ret = subresult;

      if (ret === 1) break;

      parseT = parseT.right;
    }

    // ret is now:
    // 1 if ANY matchTrees(parseSibling, saidTree) returned 1
    // ELSE: -1 if ANY returned -1
    // ELSE: 0
  } else {
    ret = matchTrees(parseT, saidT);
  }

  if (inBracket && ret === 0) {
    // changing ret to 1 due to brackets
    ret = 1;
  }

  return ret;
}

function augment_parse_nodes(parseT, saidT) {
  dontclaim = false;

  const ret = matchTrees(parseT, saidT);

  if (ret !== 1) return 0;

  if (dontclaim) return SAID_PARTIAL_MATCH;

  return 1;
}

/*******************/
/**** Main code ****/
/*******************/

/**
 * Builds a parse tree from a spec and compares it to the parse tree of the last sentence.
 * @param {import('./vocabulary.js').Vocabulary} voc the vocabulary holding the parse tree
 * @param {Uint8Array} spec the said spec: word groups (2 bytes, big-endian) and operators, ending with 0xff
 * @param {boolean|function(string): void} [verbose] a function receives the dump of the said tree
 * @param {number} [offset] where the spec starts in `spec` (e.g. a heap address with `s.heap.bytes`)
 * @returns {number} SAID_NO_MATCH, SAID_PARTIAL_MATCH (the spec matched and ended with '>': do not claim the
 *   event) or SAID_FULL_MATCH
 */
export function said(voc, spec, verbose = false, offset = 0) {
  const parse_tree_ptr = voc._parserNodes[0];

  if (voc.parserIsValid) {
    if (said_parse_spec(spec, offset, (message) => voc.s?.warn?.(message))) return SAID_NO_MATCH;

    if (typeof verbose === 'function') verbose(vocab_dump_parse_tree('Said-tree', said_tree));
    const retval = augment_parse_nodes(parse_tree_ptr, said_tree[0]);

    if (!retval) return SAID_NO_MATCH;
    else if (retval === SAID_PARTIAL_MATCH) return SAID_PARTIAL_MATCH;
    return SAID_FULL_MATCH;
  }

  return SAID_NO_MATCH;
}

/**
 * The tree of a said spec as text, in the notation of `Vocabulary.dumpParseTree()`. For debugging.
 * @param {Uint8Array} spec
 * @param {number} [offset]
 * @returns {?string} null when the spec cannot be parsed
 */
export function dumpSaidTree(spec, offset = 0) {
  if (said_parse_spec(spec, offset, null)) return null;
  return vocab_dump_parse_tree('Said-tree', said_tree);
}

/*

Some test expressions from ScummVM's debugging console, using
Codename: ICEMAN's vocabulary (test/engine-parser.test.js runs them when the game is available):

said green board & [!*] / 8af < 1f6
True

said get green board & [!*] / 8af < 1f6
False

said green board & [!*] / 8af [< 1f6 ]
True

said climb up & 19b , 426 [< 142 ] [/ 81e ]
True

said climb up ladder & 19b , 426 [< 142 ] [/ 81e ]
True

said climb down & 19b , 426 [< 142 ] [/ 81e ]
False

said climb up tree & 19b , 426 [< 142 ] [/ 81e ]
False

said climb up & 19b , 446 , 426 [< 143 ] [/ 81e ]
False

said climb down & 19b , 446 , 426 [< 143 ] [/ 81e ]
True

said use green device & 1a5 / 8c1 [< 21d ]
False

said use electronic device & 1a5 / 8c1 [< 21d ]
True

said use device & 1a5 / 8c1 [< 21d ]
True

said eat & 429 [/ !* ]
True

said eat ladder & 429 [/ !* ]
False

said look at the ladder & 3f8 / 81e [< !* ]
True

said look at the green ladder & 3f8 / 81e [< !* ]
False

said look green book & / 7f6 [< 8d2 ]
False

said look green book & 3f8 [< ca ]
True

said get a blue board for the green ladder & 3f9 / 8af [ < 1f6 ] / 81e < 1f6
False

said get a board for the green ladder & 3f9 / 8af [ < 1f6 ] / 81e < 1f6
True

said get a blue board & 3f9 / 8af [ < 1f6 ]
False

said get up  & ( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]
True

said get left  & ( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]
False

said look down & ( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]
True

said get & ( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]
True

said put washer on shaft & 455 , ( 3fa < cb ) / 8c6
True

said depth correct & [!*] < 8b1 / 22b
True

said depth acknowledged & / 46d , 460 , 44d < 8b1
True

said depth confirmed & / 46d , 460 , 44d < 8b1
True

said depth attained & / 46d , 460 , 44d < 8b1
True

*/

// Generic traversal, transformation and comparison helpers for the script AST (see ast.js).
// The counterpart of SCICompanion's ISyntaxNodeVisitor / IExploreNode (ScriptOMTraverse.cpp).

import { CHILD_KEYS, POSITION_KEYS } from './ast.js';

const positionKeys = new Set(POSITION_KEYS);

/**
 * Calls fn(child, key, index) for each direct child node of `node`, in source order.
 * `index` is the position in the array field, or -1 for single-node fields.
 */
export function forEachChild(node, fn) {
  const keys = CHILD_KEYS[node.type];
  if (!keys) return;
  for (const key of keys) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) fn(value[i], key, i);
    } else if (value && typeof value === 'object') {
      fn(value, key, -1);
    }
  }
}

/** @returns {object[]} the direct child nodes of `node`, in source order. */
export function childrenOf(node) {
  const out = [];
  forEachChild(node, (child) => out.push(child));
  return out;
}

/**
 * Depth-first traversal.
 *
 * `visitor` is either a function (called as enter) or an object with any of:
 *   enter(node, parent, key, index)  - called before the children; return false to skip them
 *   leave(node, parent, key, index)  - called after the children
 *   <NodeType>(node, parent, key, index) - called (before enter) for nodes of that type only;
 *                                          return false to skip the children
 * Script.comments are not visited (they are not part of the tree).
 *
 * @param {object} root
 * @param {Function|object} visitor
 */
export function walk(root, visitor) {
  const v = typeof visitor === 'function' ? { enter: visitor } : visitor;
  const go = (node, parent, key, index) => {
    let descend = true;
    const typed = v[node.type];
    if (typed && typed.call(v, node, parent, key, index) === false) descend = false;
    if (v.enter && v.enter(node, parent, key, index) === false) descend = false;
    if (descend) forEachChild(node, (child, k, i) => go(child, node, k, i));
    if (v.leave) v.leave(node, parent, key, index);
  };
  go(root, null, null, -1);
}

/** Collects every node of the given type(s) under root, in source order. */
export function findAll(root, ...types) {
  const out = [];
  const wanted = new Set(types);
  walk(root, (node) => { if (wanted.has(node.type)) out.push(node); });
  return out;
}

/**
 * Rebuilds a tree bottom-up. `fn(node, parent, key)` is called for every node after its children
 * have been transformed and returns:
 *   undefined  -> keep the node
 *   a node     -> replace it
 *   an array   -> splice the nodes into the parent's list (only valid for nodes held in an array
 *                 field; in a single-node field an array of length 1 is unwrapped)
 *   null       -> remove it (array fields) / set the field to null
 * The input tree is modified in place and the (possibly replaced) root is returned.
 */
export function transform(root, fn) {
  const go = (node, parent, key) => {
    const keys = CHILD_KEYS[node.type] || [];
    for (const k of keys) {
      const value = node[k];
      if (Array.isArray(value)) {
        const out = [];
        for (const child of value) {
          const r = go(child, node, k);
          if (Array.isArray(r)) out.push(...r);
          else if (r) out.push(r);
        }
        node[k] = out;
      } else if (value && typeof value === 'object') {
        const r = go(value, node, k);
        node[k] = Array.isArray(r) ? (r.length === 1 ? r[0] : { type: 'CodeBlock', statements: r }) : r;
      }
    }
    const result = fn(node, parent, key);
    return result === undefined ? node : result;
  };
  return go(root, null, null);
}

/**
 * Deep-copies a tree without position information (`pos`, `end`, `visualColumn`) and without
 * fields whose value is undefined. Handy for snapshots and for printing trees.
 */
export function stripPositions(value) {
  if (Array.isArray(value)) return value.map(stripPositions);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (positionKeys.has(key) || value[key] === undefined) continue;
      out[key] = stripPositions(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Finds the first structural difference between two trees, ignoring positions.
 * @returns {null | { path: string, a: any, b: any }} null when the trees are equal.
 */
export function astDiff(a, b, path = '') {
  if (a === b) return null;
  const aObj = a !== null && typeof a === 'object';
  const bObj = b !== null && typeof b === 'object';
  if (!aObj || !bObj) {
    // Treat absent optional fields (undefined) and false/null alike only when both are "empty".
    if ((a === undefined || a === null) && (b === undefined || b === null)) return null;
    return { path, a, b };
  }
  if (Array.isArray(a) !== Array.isArray(b)) return { path, a, b };
  if (Array.isArray(a)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const d = astDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    if (a.length !== b.length) {
      return { path: `${path}[${n}]`, a: a[n], b: b[n] };
    }
    return null;
  }
  const label = a.type ? `${path}<${a.type}>` : path;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (positionKeys.has(key)) continue;
    let av = a[key];
    let bv = b[key];
    // Optional boolean flags: absent means false.
    if (av === undefined && bv === false) av = false;
    if (bv === undefined && av === false) bv = false;
    const d = astDiff(av, bv, `${label}.${key}`);
    if (d) return d;
  }
  return null;
}

/** True when two trees are structurally equal, ignoring positions. */
export function astEqual(a, b) {
  return astDiff(a, b) === null;
}

/**
 * Returns the innermost node whose source range contains `offset` (and the chain of its ancestors,
 * outermost first), or null. Useful for editor features.
 * @returns {null | { node: object, ancestors: object[] }}
 */
export function nodeAtOffset(root, offset) {
  let found = null;
  const stack = [];
  const go = (node) => {
    if (!node.pos || !node.end || offset < node.pos.offset || offset > node.end.offset) return;
    found = { node, ancestors: stack.slice() };
    stack.push(node);
    forEachChild(node, go);
    stack.pop();
  };
  go(root);
  return found;
}

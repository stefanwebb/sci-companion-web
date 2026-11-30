// Lists (kernel side of the List/Collection classes). Lists and nodes live in the heap, as in Sierra's
// interpreter: a list is two words (first, last); a node is four (pred, succ, key, value).

const LIST_SIZE = 4;
const NODE_SIZE = 8;

const N_PRED = 0;
const N_SUCC = 2;
const N_KEY = 4;
const N_VALUE = 6;

/** Read access to lists for the other kernel modules (`s.lists`). */
export class Lists {
  constructor(s) {
    this.s = s;
    this.heap = s.heap;
  }

  /** @returns {{first: number, last: number}|null} */
  lookupList(addr) {
    if (!addr) return null;
    return { first: this.heap.r16(addr), last: this.heap.r16(addr + 2) };
  }

  /** @returns {{pred: number, succ: number, key: number, value: number}|null} */
  lookupNode(addr) {
    if (!addr) return null;
    const h = this.heap;
    return { pred: h.r16(addr + N_PRED), succ: h.r16(addr + N_SUCC), key: h.r16(addr + N_KEY), value: h.r16(addr + N_VALUE) };
  }

  /** The values of a list's nodes, in order. */
  values(listAddr) {
    const out = [];
    if (!listAddr) return out;
    const h = this.heap;
    for (let node = h.r16(listAddr), guard = 0; node && guard < 0x4000; node = h.r16(node + N_SUCC), guard++) out.push(h.r16(node + N_VALUE));
    return out;
  }

  newList() { return this.heap.alloc(LIST_SIZE); }

  newNode(value, key) {
    const node = this.heap.alloc(NODE_SIZE);
    this.heap.w16(node + N_KEY, key);
    this.heap.w16(node + N_VALUE, value);
    return node;
  }

  addToFront(list, node) {
    const h = this.heap;
    const first = h.r16(list);
    h.w16(node + N_PRED, 0);
    h.w16(node + N_SUCC, first);
    if (!first) h.w16(list + 2, node);
    else h.w16(first + N_PRED, node);
    h.w16(list, node);
  }

  addToEnd(list, node) {
    const h = this.heap;
    const last = h.r16(list + 2);
    h.w16(node + N_PRED, last);
    h.w16(node + N_SUCC, 0);
    if (!last) h.w16(list, node);
    else h.w16(last + N_SUCC, node);
    h.w16(list + 2, node);
  }

  findKey(list, key) {
    const h = this.heap;
    for (let node = h.r16(list), guard = 0; node && guard < 0x4000; node = h.r16(node + N_SUCC), guard++) {
      if (h.r16(node + N_KEY) === key) return node;
    }
    return 0;
  }

  /** Unlinks a node from its list (the node is not freed). */
  unlink(list, node) {
    const h = this.heap;
    const pred = h.r16(node + N_PRED);
    const succ = h.r16(node + N_SUCC);
    if (h.r16(list) === node) h.w16(list, succ);
    if (h.r16(list + 2) === node) h.w16(list + 2, pred);
    if (pred) h.w16(pred + N_SUCC, succ);
    if (succ) h.w16(succ + N_PRED, pred);
    h.w16(node + N_PRED, 0);
    h.w16(node + N_SUCC, 0);
  }
}

export const listKernels = {
  NewList(s) { return s.lists.newList(); },

  DisposeList(s, args) {
    const list = args[0];
    if (!list) return undefined;
    const h = s.heap;
    for (let node = h.r16(list), guard = 0; node && guard < 0x4000; guard++) {
      const next = h.r16(node + N_SUCC);
      h.free(node);
      node = next;
    }
    h.free(list);
    return undefined;
  },

  NewNode(s, args) { return s.lists.newNode(args[0], args.length === 2 ? args[1] : args[0]); },

  FirstNode(s, args) { return args[0] ? s.heap.r16(args[0]) : 0; },
  LastNode(s, args) { return args[0] ? s.heap.r16(args[0] + 2) : 0; },
  EmptyList(s, args) { return args[0] ? (s.heap.r16(args[0]) === 0 ? 1 : 0) : 0; },
  NextNode(s, args) { return args[0] ? s.heap.r16(args[0] + N_SUCC) : 0; },
  PrevNode(s, args) { return args[0] ? s.heap.r16(args[0] + N_PRED) : 0; },
  NodeValue(s, args) { return args[0] ? s.heap.r16(args[0] + N_VALUE) : 0; },

  AddToFront(s, args) {
    s.lists.addToFront(args[0], args[1]);
    if (args.length === 3) s.heap.w16(args[1] + N_KEY, args[2]);
    return undefined;
  },

  AddToEnd(s, args) {
    s.lists.addToEnd(args[0], args[1]);
    if (args.length === 3) s.heap.w16(args[1] + N_KEY, args[2]);
    return undefined;
  },

  AddAfter(s, args) {
    const [list, first, node] = args;
    const h = s.heap;
    if (!node) throw new Error('AddAfter: the new node is not a node');
    if (args.length === 4) h.w16(node + N_KEY, args[3]);
    if (first) {
      const oldNext = h.r16(first + N_SUCC);
      h.w16(node + N_PRED, first);
      h.w16(first + N_SUCC, node);
      h.w16(node + N_SUCC, oldNext);
      if (!oldNext) h.w16(list + 2, node);
      else h.w16(oldNext + N_PRED, node);
    } else {
      s.lists.addToFront(list, node);
    }
    return undefined;
  },

  FindKey(s, args) { return args[0] ? s.lists.findKey(args[0], args[1]) : 0; },

  DeleteKey(s, args) {
    if (!args[0]) return 0;
    const node = s.lists.findKey(args[0], args[1]);
    if (!node) return 0;
    s.lists.unlink(args[0], node);
    s.heap.free(node);
    return 1;
  },

  /** Sort(source collection, destination collection, object whose doit: gives each element's rank). */
  *Sort(s, args) {
    const [source, dest, orderFunc] = args;
    const size = s.readSelectorSigned(source, s.sel.size);
    if (!size) return undefined;
    const input = s.readSelector(source, s.sel.elements);
    let output = s.readSelector(dest, s.sel.elements);
    if (!output) {
      output = s.lists.newList();
      s.writeSelector(dest, s.sel.elements, output);
    }
    s.writeSelector(dest, s.sel.size, size);
    const h = s.heap;
    const items = [];
    for (let node = h.r16(input); node; node = h.r16(node + N_SUCC)) {
      const value = h.r16(node + N_VALUE);
      const key = h.r16(node + N_KEY);
      const order = yield s.invoke(orderFunc, s.sel.doit, [value]);
      items.push({ key, value, order, index: items.length });
    }
    items.sort((a, b) => (a.order - b.order) || (a.index - b.index));
    for (const item of items) s.lists.addToEnd(output, s.lists.newNode(item.value, item.key));
    return undefined;
  },
};

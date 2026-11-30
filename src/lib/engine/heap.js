// The interpreter's memory: one 64K heap, as in Sierra's interpreter.
//
// Scripts, objects, clones, lists, strings and the script stack all live in it and a pointer is a 16-bit heap
// address. Keeping the original memory model (rather than tagging values as pointer or number) means script
// code that does pointer arithmetic, reads an array out of bounds or reads a temporary before writing it
// behaves as it did on the real interpreter.
//
// Addresses below HEAP_BASE are never handed out, so 0 is NULL and small numbers are never valid pointers
// (the kernel tells a text resource number from a string pointer by "below 1000").

export const HEAP_SIZE = 0x10000;
export const HEAP_BASE = 0x0400;

const HEADER = 2;
const MIN_BLOCK = 4;

export class Heap {
  constructor() {
    this.bytes = new Uint8Array(HEAP_SIZE);
    /** Free blocks, sorted by address: [address, size] pairs. */
    this._free = [[HEAP_BASE, HEAP_SIZE - HEAP_BASE]];
    /** Size of every allocated block, by address. */
    this._used = new Map();
  }

  r8(addr) { return this.bytes[addr & 0xffff]; }
  w8(addr, value) { this.bytes[addr & 0xffff] = value; }
  r16(addr) { return this.bytes[addr & 0xffff] | (this.bytes[(addr + 1) & 0xffff] << 8); }
  /** A word read as a signed number. */
  rs16(addr) { return ((this.bytes[addr & 0xffff] | (this.bytes[(addr + 1) & 0xffff] << 8)) << 16) >> 16; }
  w16(addr, value) {
    this.bytes[addr & 0xffff] = value;
    this.bytes[(addr + 1) & 0xffff] = value >> 8;
  }

  /** The NUL-terminated string at `addr`, one character per byte. */
  getString(addr, maxLength = HEAP_SIZE) {
    const b = this.bytes;
    let end = addr & 0xffff;
    const limit = Math.min(HEAP_SIZE, end + maxLength);
    while (end < limit && b[end] !== 0) end++;
    let s = '';
    for (let i = addr & 0xffff; i < end; i += 4096) s += String.fromCharCode.apply(null, b.subarray(i, Math.min(end, i + 4096)));
    return s;
  }

  /** Writes `str` and a terminating NUL at `addr`; with `maxLength`, at most that many characters. */
  setString(addr, str, maxLength = HEAP_SIZE) {
    const n = Math.min(str.length, maxLength, HEAP_SIZE - 1 - (addr & 0xffff));
    for (let i = 0; i < n; i++) this.bytes[addr + i] = str.charCodeAt(i);
    this.bytes[addr + n] = 0;
  }

  /**
   * Allocates `size` bytes, zero-filled. The policy is the original's, so that memory fragments the same way
   * (games check for fragmentation): first fit in address order, the block taken from the start of the free
   * block, a size word in front of every allocated block, sizes rounded up to even, and a free remainder
   * smaller than 4 bytes given to the allocation.
   * @returns {number} the address; never 0
   * @throws when no block is large enough
   */
  alloc(size) {
    const addr = this.tryAlloc(size);
    if (!addr) throw new Error(`Out of heap space: the game asked for ${size} bytes and the largest free block is ${this.largestFree()}`);
    return addr;
  }

  /** Like alloc(), but returns 0 instead of throwing. */
  tryAlloc(size) {
    let need = Math.max(1, size) + HEADER;
    if (need & 1) need++;
    const free = this._free;
    for (let i = 0; i < free.length; i++) {
      const block = free[i];
      if (block[1] < need) continue;
      const start = block[0];
      if (block[1] - need < MIN_BLOCK) {
        need = block[1];
        free.splice(i, 1);
      } else {
        block[0] += need;
        block[1] -= need;
      }
      const addr = start + HEADER;
      this._used.set(addr, need);
      this.bytes.fill(0, start, start + need);
      this.w16(start, need);
      return addr;
    }
    return 0;
  }

  /** Whether `addr` is the start of an allocated block. */
  isAllocated(addr) { return this._used.has(addr); }

  /** Usable size of the allocated block at `addr`, or 0. */
  sizeOf(addr) {
    const size = this._used.get(addr);
    return size === undefined ? 0 : size - HEADER;
  }

  /** Frees a block. The bytes are left as they are, as on the original (freed code may still be running). */
  free(addr) {
    const size = this._used.get(addr);
    if (size === undefined) return false;
    this._used.delete(addr);
    const start = addr - HEADER;
    const free = this._free;
    let i = 0;
    while (i < free.length && free[i][0] < start) i++;
    free.splice(i, 0, [start, size]);
    if (i + 1 < free.length && free[i][0] + free[i][1] === free[i + 1][0]) {
      free[i][1] += free[i + 1][1];
      free.splice(i + 1, 1);
    }
    if (i > 0 && free[i - 1][0] + free[i - 1][1] === free[i][0]) {
      free[i - 1][1] += free[i][1];
      free.splice(i, 1);
    }
    return true;
  }

  /** The largest block that can be allocated (the kernel's LargestPtr). */
  largestFree() {
    let max = 0;
    for (const [, size] of this._free) if (size > max) max = size;
    return max ? max - HEADER : 0;
  }

  /** Total free space (the kernel's FreeHeap). */
  totalFree() {
    let total = 0;
    for (const [, size] of this._free) total += size;
    return total;
  }

  saveState() {
    return {
      bytes: this.bytes.slice(),
      free: this._free.map((b) => [b[0], b[1]]),
      used: [...this._used],
    };
  }

  loadState(state) {
    this.bytes.set(state.bytes);
    this._free = state.free.map((b) => [b[0], b[1]]);
    this._used = new Map(state.used);
  }
}

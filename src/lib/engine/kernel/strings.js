// Kernel functions for strings and messages: StrEnd, StrCat, StrCmp, StrLen, StrCpy, StrAt, Format,
// GetFarText, ReadNumber, StrSplit, SetQuitStr, GetMessage, Message.
// Ports ScummVM's engines/sci/engine/kstring.cpp.
//
// Strings live in the heap; a string pointer is its address. Where ScummVM tells "a pointer" from "a text
// resource number" by the segment of the value, this uses the original interpreter's rule (KFormat in
// Sierra's KERNEL.C): a value below 1000 is a text resource number.

import { ResourceType } from '../../core/resource-types.js';
import { toSigned } from '../sci-version.js';
import { strSplit } from '../gfx/text16.js';

const SIGNAL_REG = 0xffff;

/** The smallest value that is a heap pointer rather than a text resource number. */
const FIRST_POINTER = 1000;

/** SegManager::getString: the string at a heap address; the null pointer is the empty string. */
function getString(s, addr) {
  if (!addr) return '';
  return s.heap.getString(addr);
}

/**
 * Kernel::lookupText for a text resource number (never a pointer): string `index` of text resource `number`.
 */
function lookupFarText(s, number, index) {
  if (number < FIRST_POINTER) return s.lookupText(number, index);

  // A text resource numbered 1000 or above: `s.lookupText` would take the number for a pointer.
  const textres = s.resMan.find(ResourceType.Text, number);
  if (!textres) throw new Error(`text.${String(number).padStart(3, '0')} not found`);

  let seeker = 0;
  for (let i = index; i > 0 && seeker < textres.length; i--) {
    while (seeker < textres.length && textres[seeker] !== 0) seeker++;
    seeker++;
  }
  if (seeker >= textres.length) {
    s.warn(`Index ${index} out of bounds in text.${String(number).padStart(3, '0')}`);
    return '';
  }
  let text = '';
  while (seeker < textres.length && textres[seeker] !== 0) text += String.fromCharCode(textres[seeker++]);
  return text;
}

function isSpace(c) { return c === 0x20 || (c >= 0x09 && c <= 0x0d); }
function isDigit(c) { return c >= 0x30 && c <= 0x39; }

/**
 * C's strtol(str + pos, &end, 10).
 * @returns {{value: number, end: number}} `end` equals `pos` when no number was found
 */
function strtol(str, pos) {
  let p = pos;
  while (isSpace(str.charCodeAt(p))) p++;
  let sign = 1;
  if (str[p] === '-') { sign = -1; p++; } else if (str[p] === '+') p++;
  if (!isDigit(str.charCodeAt(p))) return { value: 0, end: pos };
  let value = 0;
  while (isDigit(str.charCodeAt(p))) {
    value = Math.min(value * 10 + (str.charCodeAt(p) - 0x30), 0x7fffffff);
    p++;
  }
  return { value: sign * value, end: p };
}

const ALIGN_NONE = 0;
const ALIGN_RIGHT = 1;
const ALIGN_LEFT = -1;
const ALIGN_CENTER = 2;

const DUMMY_MESSAGE = 'Message not found!';

const K_MESSAGE_GET = 0;
const K_MESSAGE_NEXT = 1;
const K_MESSAGE_SIZE = 2;
const K_MESSAGE_REFNOUN = 3;
const K_MESSAGE_REFVERB = 4;
const K_MESSAGE_REFCOND = 5;
const K_MESSAGE_PUSH = 6;
const K_MESSAGE_POP = 7;
const K_MESSAGE_LASTMESSAGE = 8;

export { DUMMY_MESSAGE };

export const stringKernels = {
  StrEnd(s, args) {
    const address = args[0];
    return (address + getString(s, address).length) & 0xffff;
  },

  StrCat(s, args) {
    let s1 = getString(s, args[0]);
    const s2 = getString(s, args[1]);

    // (The Japanese PC-9801 interpreter splits the strings here; that platform is not supported.)

    s1 += s2;
    s.heap.setString(args[0], s1);
    return args[0];
  },

  StrCmp(s, args) {
    const s1 = getString(s, args[0]);
    const s2 = getString(s, args[1]);

    // strcmp / strncmp: the difference of the first two bytes that differ.
    const n = args.length > 2 ? args[2] : Infinity;
    let result = 0;
    for (let i = 0; i < n; i++) {
      const c1 = i < s1.length ? s1.charCodeAt(i) : 0;
      const c2 = i < s2.length ? s2.charCodeAt(i) : 0;
      if (c1 !== c2 || c1 === 0) {
        result = c1 - c2;
        break;
      }
    }
    return Math.max(-32768, Math.min(32767, result)) & 0xffff;
  },

  /**
   * StrCpy(dest src [length]): a positive length copies at most that many characters and then terminates
   * the string; a negative length copies that many bytes of memory, with no terminator.
   */
  StrCpy(s, args) {
    const heap = s.heap;
    const [dest, src] = args;
    if (args.length > 2) {
      const length = toSigned(args[2]);

      if (length >= 0) {
        // SegManager::strncpy
        if (!src) {
          // Clear target string instead.
          if (length > 0) heap.w8(dest, 0);
          return dest;
        }
        if (length > 0) {
          // Sierra's strncpy: up to `length` characters, then always a terminator.
          let n = length;
          let d = dest;
          let p = src;
          for (;;) {
            const c = heap.r8(p++);
            heap.w8(d++, c);
            if (!c || !--n) break;
          }
          heap.w8(d, 0);
        }
      } else {
        // SegManager::memcpy: a forward copy, byte by byte (an overlapping copy repeats the source).
        for (let i = 0; i < -length; i++) heap.w8(dest + i, heap.r8(src + i));
      }
    } else {
      // SegManager::strcpy_
      heap.setString(dest, getString(s, src));
    }

    return dest;
  },

  /** StrAt(string index [newChar]): the character at `index`; with a third argument, replaces it. */
  StrAt(s, args) {
    if (args[0] === SIGNAL_REG) {
      s.warn('Attempt to perform kStrAt() on a signal reg');
      return 0;
    }

    // in kq5 this here gets called with offset 0xFFFF
    //  (in the desert wheng getting the staff): the address wraps, as it did in the original.
    const addr = (args[0] + args[1]) & 0xffff;
    const value = s.heap.r8(addr);
    if (args.length > 2) s.heap.w8(addr, args[2] & 0xff); /* Request to modify this char */

    return value;
  },

  ReadNumber(s, args) {
    const source = getString(s, args[0]);
    let pos = 0;

    while (isSpace(source.charCodeAt(pos))) pos++; /* Skip whitespace */

    let result = 0;
    let sign = 1;

    if (source[pos] === '-') {
      sign = -1;
      pos++;
    }
    if (source[pos] === '$') {
      // Hexadecimal input
      pos++;
      for (; pos < source.length; pos++) {
        const c = source.charCodeAt(pos);
        let x = 0;
        if (c >= 0x30 && c <= 0x39) x = c - 0x30;
        else if (c >= 0x61 && c <= 0x66) x = c - 0x61 + 10;
        else if (c >= 0x41 && c <= 0x46) x = c - 0x41 + 10;
        else break; // Stop if we encounter anything other than a digit (like atoi)
        result = toSigned((result * 16 + x) & 0xffff);
      }
    } else {
      // Decimal input. We can not use strtol/atoi in here, because while
      // Sierra used atoi, it was a non standard compliant atoi, that didn't
      // do clipping. In SQ4 we get the door code in here and that's even
      // larger than uint32!
      for (; pos < source.length; pos++) {
        const c = source.charCodeAt(pos);
        if (c < 0x30 || c > 0x39) break; // Stop if we encounter anything other than a digit (like atoi)
        result = toSigned((result * 10 + (c - 0x30)) & 0xffff);
      }
    }

    result *= sign;

    return result & 0xffff;
  },

  /*  Format(targ_address, textresnr, index_inside_res, ...)
  ** or
  **  Format(targ_address, heap_text_addr, ...)
  ** Formats the text from text.textresnr (offset index_inside_res) or heap_text_addr according to
  ** the supplied parameters and writes it to the targ_address.
  */
  Format(s, args) {
    const argc = args.length;
    const dest = args[0];
    let target = '';
    const position = args[1] ?? 0; /* source */
    let mode = 0;
    let paramindex = 0; /* Next parameter to evaluate */
    let startarg;
    let strLength = 0; /* Used for stuff like "%13s" */
    let unsignedVar = false;

    if (position >= FIRST_POINTER) {
      startarg = 2;
    } else {
      // WORKAROUND: QFG1 VGA Mac calls this without the first parameter (dest). It then
      // treats the source as the dest and overwrites the source string with an empty string.
      if (argc < 3) return 0;

      startarg = 3; /* First parameter to use for formatting */
    }

    const index = (startarg === 3) ? args[2] : 0;
    const source = s.lookupText(position, index);
    let sourcePos = 0;

    /* Parameters are copied to prevent overwriting */
    const argument = (i) => args[startarg + i] ?? 0;

    while (sourcePos < source.length) {
      let xfer = source[sourcePos++];
      if (xfer === '%') {
        if (mode === 1) {
          target += '%'; /* Literal % by using "%%" */
          mode = 0;
        } else {
          mode = 1;
          strLength = 0;
        }
      } else if (mode === 1) { /* xfer != '%' */
        let fillchar = ' ';
        let align = ALIGN_NONE;

        const writestart = target.length; /* Start of the written string, used after the switch */

        if (isDigit(xfer.charCodeAt(0)) || xfer === '-' || xfer === '=') {
          if (xfer === '0') fillchar = '0';
          else if (xfer === '=') align = ALIGN_CENTER;
          else sourcePos--; // Go to start of length argument

          const parsed = strtol(source, sourcePos);
          strLength = parsed.value;

          if (parsed.end > sourcePos) sourcePos = parsed.end;

          if (strLength < 0) {
            align = ALIGN_LEFT;
            strLength = -strLength;
          } else if (align !== ALIGN_CENTER) {
            align = ALIGN_RIGHT;
          }

          // The end of the format string in the middle of a directive: ScummVM reads on past the
          // terminator; stop instead.
          if (sourcePos >= source.length) {
            target += '%';
            break;
          }
          xfer = source[sourcePos++];
        } else {
          strLength = 0;
        }

        switch (xfer) {
          case 's': { /* Copy string */
            const reg = argument(paramindex);

            const tempsource = s.lookupText(reg, argument(paramindex + 1));
            const slen = tempsource.length;
            let extralen = strLength - slen;
            if (extralen < 0) extralen = 0;

            if (reg >= FIRST_POINTER) paramindex++; /* Heap address? */
            else paramindex += 2; /* No, text resource address */

            switch (align) {
              case ALIGN_NONE:
              case ALIGN_RIGHT:
                target += ' '.repeat(extralen); /* Format into the text */
                extralen = 0;
                break;

              case ALIGN_CENTER:
                target += ' '.repeat(extralen >> 1); /* Format into the text */
                break;

              default:
                break;
            }

            target += tempsource;

            switch (align) {
              case ALIGN_CENTER:
                align = 0;
                target += ' '.repeat(extralen - (extralen >> 1)); /* Format into the text */
                break;

              default:
                break;
            }

            mode = 0;
            break;
          }

          case 'c': { /* insert character */
            if (align >= 0) {
              while (strLength-- > 1) target += ' '; /* Format into the text */
            }
            const argchar = argument(paramindex++) & 0xff;
            if (argchar) target += String.fromCharCode(argchar);
            mode = 0;
            break;
          }

          case 'x':
          case 'u':
            unsignedVar = true;
            /* fall through */
          case 'd': { /* Copy decimal */
            let val = argument(paramindex);
            if (!unsignedVar) val = toSigned(val);

            target += xfer === 'x' ? val.toString(16) : String(val);
            paramindex++;

            unsignedVar = false;

            mode = 0;
            break;
          }

          default:
            target += '%';
            target += xfer;
            mode = 0;
        }

        if (align) {
          const written = target.length - writestart;
          const padding = strLength - written;

          if (padding > 0) {
            if (align > 0) {
              target = target.slice(0, writestart) + fillchar.repeat(padding) + target.slice(writestart);
            } else {
              target += ' '.repeat(padding);
            }
          }
        }
      } else { /* mode != 1 */
        target += xfer;
      }
    }

    s.heap.setString(dest, target);

    return dest; /* Return target addr */
  },

  StrLen(s, args) {
    return getString(s, args[0]).length;
  },

  GetFarText(s, args) {
    const text = lookupFarText(s, args[0], args[1]);

    // If the third argument is NULL, allocate memory for the destination. This
    // occurs in SCI1 Mac games. The memory will later be freed by the game's
    // scripts.
    let dest = args[2] ?? 0;
    if (!dest) dest = s.heap.alloc(text.length + 1);

    s.heap.setString(dest, text); // Copy the string and get return value
    return dest;
  },

  /** GetMessage(noun module verb buffer): the SCI1 late message function. */
  GetMessage(s, args) {
    const tuple = { noun: args[0] & 0xff, verb: args[2] & 0xff, cond: 0, seq: 1 };

    s.msgState.getMessage(args[1], tuple, args[3]);

    return args[3];
  },

  /** Message(function ...): the SCI1.1 message functions. */
  Message(s, args) {
    const argc = args.length;
    const func = args[0];
    const module = (argc >= 2) ? args[1] : 0;

    let tuple = { noun: 0, verb: 0, cond: 0, seq: 1 };

    if (argc >= 6) tuple = { noun: args[2] & 0xff, verb: args[3] & 0xff, cond: args[4] & 0xff, seq: args[5] & 0xff };

    switch (func) {
      case K_MESSAGE_GET:
        return s.msgState.getMessage(module, tuple, (argc === 7 ? args[6] : 0));
      case K_MESSAGE_NEXT:
        return s.msgState.nextMessage((argc === 2 ? args[1] : 0));
      case K_MESSAGE_SIZE:
        return s.msgState.messageSize(module, tuple);
      case K_MESSAGE_REFCOND:
      case K_MESSAGE_REFVERB:
      case K_MESSAGE_REFNOUN: {
        const t = s.msgState.messageRef(module, tuple);

        if (t) {
          switch (func) {
            case K_MESSAGE_REFCOND:
              return t.cond;
            case K_MESSAGE_REFVERB:
              return t.verb;
            case K_MESSAGE_REFNOUN:
              return t.noun;
            default:
              break;
          }
        }

        return SIGNAL_REG;
      }
      case K_MESSAGE_LASTMESSAGE: {
        const { module: lastModule, tuple: msg } = s.msgState.lastQuery();

        const buffer = args[1] ?? 0;
        if (buffer) {
          s.heap.w16(buffer, lastModule);
          s.heap.w16(buffer + 2, msg.noun);
          s.heap.w16(buffer + 4, msg.verb);
          s.heap.w16(buffer + 6, msg.cond);
          s.heap.w16(buffer + 8, msg.seq);
        } else {
          s.warn('Message: the buffer for the last message is a null pointer');
        }

        return 0;
      }
      case K_MESSAGE_PUSH:
        s.msgState.pushCursorStack();
        break;
      case K_MESSAGE_POP:
        s.msgState.popCursorStack();
        break;
      default:
        s.warn(`Message: subfunction ${func} invoked (not implemented)`);
    }

    return 0;
  },

  SetQuitStr() {
    // The text DOS shows after the game has ended: nothing to do with it.
    return undefined;
  },

  /**
   * StrSplit(dest source [separator]): the text of a multilingual string ("English#GDeutsch") in the
   * language the game prints in, followed by the separator and the subtitle language's text if one is set.
   */
  StrSplit(s, args) {
    const format = getString(s, args[1]);
    let sep = null;
    if (args[2]) sep = getString(s, args[2]);
    const str = strSplit(s, format, sep);

    if (!args[0]) {
      s.warn(`StrSplit: the buffer is a null pointer and cannot hold the following text of ${str.length + 1} bytes: '${str}'`);
      return 0;
    }
    s.heap.setString(args[0], str);
    return args[0];
  },
};

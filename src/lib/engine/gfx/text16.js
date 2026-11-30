// GfxText16: text measuring, word wrapping and drawing for SCI0 - SCI1.1 games.
// Ported from ScummVM engines/sci/graphics/text16.cpp / text16.h (no Shift-JIS, Korean, right-to-left or
// Mac font paths), plus SciEngine::strSplitLanguage of engine/state.cpp.
//
// Text is a JS string with one character per byte (0..255). Where the C++ takes a `const char *&` that it
// advances, the JS takes a cursor object `{ text, pos }` and advances `pos`.

import { SciVersion } from '../sci-version.js';
import {
  Rect, charAt,
  SCI_TEXT16_ALIGNMENT_RIGHT, SCI_TEXT16_ALIGNMENT_CENTER, SCI_TEXT16_ALIGNMENT_LEFT,
} from './helpers.js';

export { SCI_TEXT16_ALIGNMENT_RIGHT, SCI_TEXT16_ALIGNMENT_CENTER, SCI_TEXT16_ALIGNMENT_LEFT };

// kLanguage
export const K_LANG_NONE = 0;
export const K_LANG_ENGLISH = 1;
export const K_LANG_FRENCH = 33;
export const K_LANG_SPANISH = 34;
export const K_LANG_ITALIAN = 39;
export const K_LANG_GERMAN = 49;
export const K_LANG_JAPANESE = 81;
export const K_LANG_PORTUGUESE = 351;

function charToLanguage(c) {
  switch (c) {
  case 0x46: // 'F'
    return K_LANG_FRENCH;
  case 0x53: // 'S'
    return K_LANG_SPANISH;
  case 0x49: // 'I'
    return K_LANG_ITALIAN;
  case 0x47: // 'G'
    return K_LANG_GERMAN;
  case 0x4a: // 'J'
  case 0x6a: // 'j'
    return K_LANG_JAPANESE;
  case 0x50: // 'P'
    return K_LANG_PORTUGUESE;
  default:
    return K_LANG_NONE;
  }
}

/**
 * The part of a multilingual string ("English#GDeutsch") for the requested language.
 * @returns {{text: string, secondaryLanguage: number, languageSplitter: number}} `languageSplitter` is the
 *   two-character delimiter found (first character in the low byte), 0 if the string has none
 */
export function getSciLanguageString(str, requestedLanguage) {
  let foundLanguage = K_LANG_NONE;
  let languageSplitter = 0;
  let pos = 0;
  let curChar = 0;

  for (;;) {
    curChar = charAt(str, pos);
    if (!curChar) break;

    if (curChar === 0x25 || curChar === 0x23) { // '%' or '#'
      const curChar2 = charAt(str, pos + 1);
      foundLanguage = charToLanguage(curChar2);

      if (foundLanguage !== K_LANG_NONE) {
        languageSplitter = curChar | (curChar2 << 8);
        break;
      }
    }
    pos++;
  }

  let text = str;
  if (foundLanguage === requestedLanguage && foundLanguage !== K_LANG_NONE) {
    text = str.substring(pos + 2);
  } else if (curChar) {
    text = str.substring(0, pos);
  }
  return { text, secondaryLanguage: foundLanguage, languageSplitter };
}

const hostLanguages = {
  fr: K_LANG_FRENCH, es: K_LANG_SPANISH, it: K_LANG_ITALIAN, de: K_LANG_GERMAN, ja: K_LANG_JAPANESE, pt: K_LANG_PORTUGUESE,
};

/**
 * The language the game currently prints in: its `printLang` property; when that is unset (or in SCI1.1,
 * which fixes the language in the configuration) the language of the game version, `s.language`
 * ('en', 'fr', 'es', 'it', 'de', 'ja', 'pt'; English when absent).
 */
export function getSciLanguage(s) {
  let lang = K_LANG_ENGLISH;

  if (s.sel.printLang !== undefined && s.sel.printLang !== -1) {
    lang = s.readSelector(s.gameObject, s.sel.printLang);

    if (s.sciVersion >= SciVersion.V1_1 || lang === K_LANG_NONE) {
      lang = hostLanguages[s.language] ?? K_LANG_ENGLISH;
      // WORKAROUND: The French version of LSL1VGA is a fan patch that's based
      // on the official Spanish version: the scripts require printLang to be Spanish.
      if (lang === K_LANG_FRENCH && s.gameId === 'lsl1sci') lang = K_LANG_SPANISH;
    }
  }

  return lang;
}

/**
 * SciEngine::strSplitLanguage: picks the active language out of a multilingual string and, when the game
 * has a subtitle language and `sep` is given, appends `sep` and the subtitle text.
 * @param {object} s engine state
 * @param {string} str
 * @param {string|null} sep
 * @returns {{text: string, languageSplitter: number}}
 */
export function strSplitLanguage(s, str, sep = null) {
  const activeLanguage = getSciLanguage(s);
  let subtitleLanguage = K_LANG_NONE;

  if (s.sel.subtitleLang !== undefined && s.sel.subtitleLang !== -1) {
    subtitleLanguage = s.readSelector(s.gameObject, s.sel.subtitleLang);
  }

  const found = getSciLanguageString(str, activeLanguage);
  let retval = found.text;

  // Don't add subtitle when separator is not set, subtitle language is not set, or
  // string contains only one language
  if (sep === null || subtitleLanguage === K_LANG_NONE || found.secondaryLanguage === K_LANG_NONE) {
    return { text: retval, languageSplitter: found.languageSplitter };
  }

  // Add subtitle, unless the subtitle language doesn't match the languages in the string
  if (subtitleLanguage === K_LANG_ENGLISH || subtitleLanguage === found.secondaryLanguage) {
    retval += sep;
    retval += getSciLanguageString(str, subtitleLanguage).text;
  }

  return { text: retval, languageSplitter: found.languageSplitter };
}

/** SciEngine::strSplit */
export function strSplit(s, str, sep = null) {
  return strSplitLanguage(s, str, sep).text;
}

/**
 * GameFeatures::useEarlyGetLongestTextCalculations: early interpreters broke a line one character late
 * when a word alone did not fit.
 */
function useEarlyGetLongestTextCalculations(s) {
  if (s.features && typeof s.features.useEarlyGetLongestTextCalculations === 'function') {
    return !!s.features.useEarlyGetLongestTextCalculations();
  }
  switch (s.sciVersion) {
  // All SCI0, confirmed: LSL2, LB1, ICEMAN, SQ3
  case SciVersion.V0_EARLY:
  case SciVersion.V0_LATE:
    return true;
  // SCI01: confirmed KQ1 and QFG1 Japanese, fixed in SQ3 and LSL3 multilingual PC
  case SciVersion.V01:
    return s.gameId === 'kq1sci' || s.gameId === 'qfg1';
  // QFG2, confirmed 1.000 and 1.105 (first and last versions)
  case SciVersion.V1_EGA_ONLY:
    return true;
  // SCI1 Early: just KQ5 English PC versions
  case SciVersion.V1_EARLY:
    return s.gameId === 'kq5';
  // Fixed in all other versions
  default:
    return false;
  }
}

function isDigit(c) {
  return c >= 0x30 && c <= 0x39;
}

/**
 * Text16 class, handles text calculation and displaying of text for SCI0->SCI1.1 games
 */
export class GfxText16 {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
    this.init();
  }

  init() {
    /** The font of the last GetFont() / SetFont(). */
    this._font = null;
    this._codeFonts = [];
    this._codeFontsCount = 0;
    this._codeColors = [];
    this._codeColorsCount = 0;
    this._useEarlyGetLongestTextCalculations = useEarlyGetLongestTextCalculations(this.gfx.s);
    this._codeRefTempRect = new Rect();
    this._codeRefRects = [];
  }

  get font() { return this._font; }

  GetFontId() {
    return this.gfx.ports._curPort.fontId;
  }

  // (ScummVM only asks the cache when the font number changes; asking every time gives the same font and
  // lets a font that was edited while the game runs take effect.)
  GetFont() {
    this._font = this.gfx.cache.getFont(this.gfx.ports._curPort.fontId);

    return this._font;
  }

  SetFont(fontId) {
    this._font = this.gfx.cache.getFont(fontId);

    const curPort = this.gfx.ports._curPort;
    curPort.fontId = this._font.getResourceId();
    curPort.fontHeight = this._font.getHeight();
  }

  /**
   * This internal function gets called as soon as a '|' is found in a text. It
   * will process the encountered code and set new font/set color.
   * @param {{text: string, pos: number}} textRef positioned after the '|'; advanced past the code
   * @returns {number} textcode character count
   */
  CodeProcessing(textRef, orgFontId, orgPenColor, doingDrawing) {
    const text = textRef.text;
    const curPort = this.gfx.ports._curPort;
    // Find the end of the textcode
    const textCode = textRef.pos;
    let textCodeSize = 1;
    while (charAt(text, textRef.pos) !== 0 && charAt(text, textRef.pos++) !== 0x7c) {
      textCodeSize++;
    }

    // possible TextCodes:
    //  c -> sets textColor to current port pen color
    //  cX -> sets textColor to _textColors[X-1]
    const curCode = charAt(text, textCode);
    let curCodeParm = 0;
    for (let p = textCode + 1; isDigit(charAt(text, p)); p++) curCodeParm = curCodeParm * 10 + (charAt(text, p) - 0x30);
    curCodeParm = (curCodeParm << 24) >> 24; // signed char
    if (!isDigit(charAt(text, textCode + 1))) curCodeParm = -1;

    switch (curCode) {
    case 0x63: // 'c': set text color
      if (curCodeParm === -1) {
        curPort.penClr = orgPenColor;
      } else if (curCodeParm >= 0 && curCodeParm < this._codeColorsCount) {
        curPort.penClr = this._codeColors[curCodeParm];
      }
      break;
    case 0x66: // 'f': set text font
      if (curCodeParm === -1) {
        this.SetFont(orgFontId);
      } else if (curCodeParm >= 0 && curCodeParm < this._codeFontsCount) {
        this.SetFont(this._codeFonts[curCodeParm]);
      }
      break;
    case 0x72: // 'r': reference (used in pepper)
      if (doingDrawing) {
        if (this._codeRefTempRect.top === -1) {
          // Starting point
          this._codeRefTempRect.top = curPort.curTop;
          this._codeRefTempRect.left = curPort.curLeft;
        } else {
          // End point reached
          this._codeRefTempRect.bottom = curPort.curTop + curPort.fontHeight;
          this._codeRefTempRect.right = curPort.curLeft;
          this._codeRefRects.push(this._codeRefTempRect.clone());
          this._codeRefTempRect.left = -1;
          this._codeRefTempRect.top = -1;
        }
      }
      break;
    default:
      break;
    }
    return textCodeSize;
  }

  /**
   * Return max # of chars to fit maxwidth with full words, does not include breaking space.
   * Also adjusts the text position to the start of the next line for the caller.
   * @param {{text: string, pos: number}} textRef start of the line; advanced to the start of the next one
   * @param {number} maxWidth in pixels
   * @param {number} orgFontId
   * @returns {number} the number of characters of this line
   */
  GetLongest(textRef, maxWidth, orgFontId) {
    const ports = this.gfx.ports;
    const text = textRef.text;
    let curChar = 0;
    let lastSpacePos = 0;
    let lastSpaceCharCount = 0;
    let curCharCount = 0;
    let resultCharCount = 0;
    let tempWidth = 0;
    const previousFontId = this.GetFontId();
    const previousPenColor = ports._curPort.penClr;

    this.GetFont();
    if (!this._font) return 0;

    for (;;) {
      curChar = charAt(text, textRef.pos);

      let done = false;
      switch (curChar) {
      case 0x7c:
        if (this.gfx.s.sciVersion >= SciVersion.V1_1) {
          curCharCount++; textRef.pos++;
          curCharCount += this.CodeProcessing(textRef, orgFontId, previousPenColor, false);
          continue;
        }
        break;

      // We need to add 0xD, 0xA and 0xD 0xA to curCharCount and then exit
      //  which means, we split text like for example
      //  - 'Mature, experienced software analyst available.' 0xD 0xA
      //    'Bug installation a proven speciality. "No version too clean."' (normal game text, this is from lsl2)
      //  - 0xA '-------' 0xA (which is the official sierra subtitle separator) (found in multilingual versions)
      //  Sierra did it the same way.
      case 0xd:
        // Check, if 0xA is following, if so include it as well
        if (charAt(text, textRef.pos + 1) === 0xa) {
          curCharCount++; textRef.pos++;
        }
        // fall through
      case 0xa:
        curCharCount++; textRef.pos++;
        // fall through
      case 0:
        this.SetFont(previousFontId);
        ports.penColor(previousPenColor);
        return curCharCount;

      case 0x20: // ' '
        lastSpaceCharCount = curCharCount; // return count up to (but not including) breaking space
        lastSpacePos = textRef.pos + 1; // remember position right after the current space
        break;

      default:
        break;
      }
      tempWidth += this._font.getCharWidth(curChar);

      // Width is too large? -> break out
      if (tempWidth > maxWidth) break;

      // the previous greater than test was originally a greater than or equals when
      //  no space character had been reached yet
      if (this._useEarlyGetLongestTextCalculations) {
        if (lastSpaceCharCount === 0 && tempWidth === maxWidth) done = true;
      }
      if (done) break;

      // go to next character
      curCharCount++; textRef.pos++;
    }

    if (lastSpaceCharCount) {
      // Break and at least one space was found before that
      resultCharCount = lastSpaceCharCount;

      // additionally skip over all spaces, that are following that space, but don't count them for displaying purposes
      textRef.pos = lastSpacePos;
      while (charAt(text, textRef.pos) === 0x20) textRef.pos++;
    } else {
      // Break without spaces found, we split the very first word

      // Add a character to the count for games whose interpreter would count the
      //  character that exceeded the width if a space hadn't been reached yet.
      //  Fixes #10000 where the notebook in LB1 room 786 displays "INCOMPLETE" with
      //  a width that's too short which would have otherwise wrapped the last "E".
      if (this._useEarlyGetLongestTextCalculations) {
        curCharCount++; textRef.pos++;
      }

      // We split the word in that case
      resultCharCount = curCharCount;
    }
    this.SetFont(previousFontId);
    ports.penColor(previousPenColor);
    return resultCharCount;
  }

  /**
   * Measures `len` characters of `text` starting at `from`.
   * @param {boolean} restoreFont put back the font and pen colour that text codes changed
   * @returns {{textWidth: number, textHeight: number}}
   */
  Width(text, from, len, orgFontId, restoreFont) {
    const ports = this.gfx.ports;
    const previousFontId = this.GetFontId();
    const previousPenColor = ports._curPort.penClr;

    let textWidth = 0;
    let textHeight = 0;

    this.GetFont();
    if (this._font) {
      const textRef = { text, pos: from };
      while (len-- > 0) {
        const curChar = charAt(text, textRef.pos++);

        switch (curChar) {
        case 0x0a:
        case 0x0d:
          textHeight = Math.max(textHeight, ports._curPort.fontHeight);
          break;
        case 0x7c:
          // pipe character is a control character in SCI1.1, otherwise treat as normal
          if (this.gfx.s.sciVersion >= SciVersion.V1_1) {
            len -= this.CodeProcessing(textRef, orgFontId, 0, false);
            break;
          }
          // fall through
        default:
          textHeight = Math.max(textHeight, ports._curPort.fontHeight);
          textWidth += this._font.getCharWidth(curChar);
        }
      }
    }
    // When calculating size, we do not restore font because we need the current (code modified) font active
    //  If we are drawing this is called inbetween, so font needs to get restored
    //  If we are calculating size of just one fixed string (::StringWidth), then we need to restore
    if (restoreFont) {
      this.SetFont(previousFontId);
      ports.penColor(previousPenColor);
    }
    return { textWidth, textHeight };
  }

  /** @returns {{textWidth: number, textHeight: number}} the size of `str` on one line */
  StringWidth(str, orgFontId) {
    return this.Width(str, 0, str.length, orgFontId, true);
  }

  /**
   * DrawString(str): draws at the pen position with the port's font and colour.
   * DrawString(str, orgFontId, orgPenColor): the same, naming the font and colour text codes return to.
   */
  DrawString(str, orgFontId, orgPenColor) {
    if (orgFontId !== undefined) {
      this.Draw(str, 0, str.length, orgFontId, orgPenColor);
      return;
    }
    const ports = this.gfx.ports;
    const previousFontId = this.GetFontId();
    const previousPenColor = ports._curPort.penClr;

    this.Draw(str, 0, str.length, previousFontId, previousPenColor);
    this.SetFont(previousFontId);
    ports.penColor(previousPenColor);
  }

  /**
   * Computes the size of `text` when wrapped at `maxWidth` pixels, into `rect` (left and top become 0).
   * @param {Rect} rect receives the result
   * @param {number} fontId -1 for the port's font
   * @param {number} maxWidth 0 for the default (192); negative for a single line
   * @returns {number} rect.right
   */
  Size(rect, text, languageSplitter, fontId, maxWidth) {
    const ports = this.gfx.ports;
    const previousFontId = this.GetFontId();
    const previousPenColor = ports._curPort.penClr;
    let maxTextWidth = 0;

    if (fontId !== -1) this.SetFont(fontId);
    else fontId = previousFontId;

    rect.top = 0;
    rect.left = 0;

    if (maxWidth < 0) { // force output as single line
      const size = this.StringWidth(text, fontId);
      rect.bottom = size.textHeight;
      rect.right = size.textWidth;
    } else {
      // rect.right=found widest line with RTextWidth and GetLongest
      // rect.bottom=num. lines * GetPointSize
      rect.right = maxWidth || 192;
      const textRef = { text, pos: 0 }; // in work position for GetLongest()
      let curTextLine = 0; // starting point of current line

      let totalHeight = 0;
      while (charAt(text, textRef.pos)) {
        const charCount = this.GetLongest(textRef, rect.right, fontId);
        if (charCount === 0) break;
        const size = this.Width(text, curTextLine, charCount, fontId, false);
        maxTextWidth = Math.max(size.textWidth, maxTextWidth);
        totalHeight += size.textHeight;
        curTextLine = textRef.pos;
      }
      rect.bottom = totalHeight;
      rect.right = maxWidth || Math.min(rect.right, maxTextWidth);
    }
    this.SetFont(previousFontId);
    ports.penColor(previousPenColor);
    return rect.right;
  }

  /** Draws `len` characters of `text` from `from` at the pen position, moving the pen. */
  Draw(text, from, len, orgFontId, orgPenColor) {
    this.GetFont();
    if (!this._font) return;

    const ports = this.gfx.ports;
    const curPort = ports._curPort;
    const rect = new Rect();
    rect.top = curPort.curTop;
    rect.bottom = rect.top + curPort.fontHeight;
    const textRef = { text, pos: from };
    while (len-- > 0) {
      const curChar = charAt(text, textRef.pos++);

      switch (curChar) {
      case 0x0a:
      case 0x0d:
      case 0:
        break;
      case 0x7c:
        // pipe character is a control character in SCI1.1, otherwise treat as normal
        if (this.gfx.s.sciVersion >= SciVersion.V1_1) {
          len -= this.CodeProcessing(textRef, orgFontId, orgPenColor, true);
          break;
        }
        // fall through
      default: {
        const charWidth = this._font.getCharWidth(curChar);
        // clear char
        if (curPort.penMode === 1) {
          rect.left = curPort.curLeft;
          rect.right = rect.left + charWidth;
          this.gfx.paint16.eraseRect(rect);
        }
        // CharStd
        this._font.draw(curChar, curPort.top + curPort.curTop, curPort.left + curPort.curLeft, curPort.penClr, curPort.greyedOutput);
        curPort.curLeft += charWidth;
      }
      }
    }
  }

  /** Draw(), then shows the line on screen. */
  Show(text, from, len, orgFontId, orgPenColor) {
    const ports = this.gfx.ports;
    const rect = new Rect();

    rect.top = ports._curPort.curTop;
    rect.bottom = rect.top + ports.getPointSize();
    rect.left = ports._curPort.curLeft;
    this.Draw(text, from, len, orgFontId, orgPenColor);
    rect.right = ports._curPort.curLeft;
    this.gfx.paint16.bitsShow(rect);
  }

  /**
   * Draws a text in rect, wrapped and aligned.
   * @param {string} text
   * @param {number} languageSplitter unused without the CJK paths; kept for the ScummVM signature
   * @param {boolean} show show each line on screen as it is drawn
   * @param {Rect} rect
   * @param {number} alignment SCI_TEXT16_ALIGNMENT_*
   * @param {number} fontId -1 for the port's font
   */
  Box(text, languageSplitter, show, rect, alignment, fontId) {
    const ports = this.gfx.ports;
    let offset = 0;
    let hline = 0;
    const previousFontId = this.GetFontId();
    const previousPenColor = ports._curPort.penClr;
    const textRef = { text, pos: 0 };
    let curTextLine = 0;

    if (fontId !== -1) this.SetFont(fontId);
    else fontId = previousFontId;

    // Reset reference code rects
    this._codeRefRects = [];
    this._codeRefTempRect.left = -1;
    this._codeRefTempRect.top = -1;

    while (charAt(text, textRef.pos)) {
      const charCount = this.GetLongest(textRef, rect.width(), fontId);
      if (charCount === 0) break;
      const { textWidth, textHeight } = this.Width(text, curTextLine, charCount, fontId, true);
      switch (alignment) {
      case SCI_TEXT16_ALIGNMENT_RIGHT:
        offset = rect.width() - textWidth;
        break;
      case SCI_TEXT16_ALIGNMENT_CENTER:
        offset = Math.trunc((rect.width() - textWidth) / 2);
        break;
      case SCI_TEXT16_ALIGNMENT_LEFT:
        offset = 0;
        break;

      default:
        this.gfx.s.warn(`Invalid alignment ${alignment} used in TextBox()`);
      }

      ports.moveTo(rect.left + offset, rect.top + hline);

      if (show) {
        this.Show(text, curTextLine, charCount, fontId, previousPenColor);
      } else {
        this.Draw(text, curTextLine, charCount, fontId, previousPenColor);
      }

      hline += textHeight;
      curTextLine = textRef.pos;
    }
    this.SetFont(previousFontId);
    ports.penColor(previousPenColor);
  }

  /**
   * we need to have a separate status drawing code
   *  In KQ4 the IV char is actually 0xA, which would otherwise get considered as linebreak and not printed
   */
  DrawStatus(str) {
    this.GetFont();
    if (!this._font) return;

    const curPort = this.gfx.ports._curPort;
    for (let i = 0; i < str.length; i++) {
      const curChar = str.charCodeAt(i) & 0xff;
      switch (curChar) {
      case 0:
        break;
      default: {
        const charWidth = this._font.getCharWidth(curChar);
        this._font.draw(curChar, curPort.top + curPort.curTop, curPort.left + curPort.curLeft, curPort.penClr, curPort.greyedOutput);
        curPort.curLeft += charWidth;
      }
      }
    }
  }

  /**
   * The rectangles of the |r| reference codes of the text drawn last, as a heap block of four words each
   * (left, top, right, bottom in screen coordinates), ended by four words 0x7777.
   * @returns {number} heap address, 0 when the text had no references
   */
  allocAndFillReferenceRectArray() {
    const rectCount = this._codeRefRects.length;
    if (rectCount) {
      const heap = this.gfx.s.heap;
      const ports = this.gfx.ports;
      const rectArray = heap.alloc(4 * 2 * (rectCount + 1));
      let ptr = rectArray;
      for (let curRect = 0; curRect < rectCount; curRect++) {
        const r = this._codeRefRects[curRect];
        let p = ports.kernelLocalToGlobal(r.left, r.top);
        r.left = p.x; r.top = p.y;
        p = ports.kernelLocalToGlobal(r.right, r.bottom);
        r.right = p.x; r.bottom = p.y;
        heap.w16(ptr + 0, r.left & 0xffff);
        heap.w16(ptr + 2, r.top & 0xffff);
        heap.w16(ptr + 4, r.right & 0xffff);
        heap.w16(ptr + 6, r.bottom & 0xffff);
        ptr += 8;
      }
      heap.w16(ptr + 0, 0x7777);
      heap.w16(ptr + 2, 0x7777);
      heap.w16(ptr + 4, 0x7777);
      heap.w16(ptr + 6, 0x7777);
      return rectArray;
    }
    return 0;
  }

  /**
   * kTextSize.
   * @param {number} font -1 for the port's font
   * @param {number} maxWidth 0 for the default width, negative for one line
   * @returns {{textWidth: number, textHeight: number}}
   */
  kernelTextSize(text, languageSplitter, font, maxWidth) {
    const rect = new Rect(0, 0, 0, 0);
    this.Size(rect, text, languageSplitter, font, maxWidth);
    return { textWidth: rect.width(), textHeight: rect.height() };
  }

  /**
   * Used SCI1+ for text codes: the fonts |f0|, |f1|... select.
   * @param {number[]} argv font numbers
   */
  kernelTextFonts(argv) {
    this._codeFontsCount = argv.length;
    this._codeFonts = Array.from(argv, (v) => v & 0xffff);
  }

  /**
   * Used SCI1+ for text codes: the colours |c0|, |c1|... select.
   * @param {number[]} argv palette indices
   */
  kernelTextColors(argv) {
    this._codeColorsCount = argv.length;
    this._codeColors = Array.from(argv, (v) => v & 0xffff);
  }

  // ---- save games

  saveState() {
    return {
      codeFonts: this._codeFonts.slice(),
      codeColors: this._codeColors.slice(),
    };
  }

  loadState(state) {
    this._codeFonts = state.codeFonts.slice();
    this._codeFontsCount = this._codeFonts.length;
    this._codeColors = state.codeColors.slice();
    this._codeColorsCount = this._codeColors.length;
    this._font = null;
    this._codeRefRects = [];
  }
}

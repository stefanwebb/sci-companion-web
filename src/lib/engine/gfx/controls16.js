// GfxControls16: drawing of dialog controls (buttons, text, edit fields, icons, list boxes) and the
// in-kernel line editor of kEditControl. Ported from ScummVM engines/sci/graphics/controls16.cpp /
// controls16.h (no Mac fonts, PC-98, right-to-left text or text-to-speech).

import { SciVersion } from '../sci-version.js';
import {
  Rect, charAt, kSciEvent, kSciKey, kSciKeyMod,
  SCI_TEXT16_ALIGNMENT_CENTER, SCI_TEXT16_ALIGNMENT_LEFT,
} from './helpers.js';

// Control state flags
export const SCI_CONTROLS_STYLE_ENABLED = 0x0001; // enabled buttons
export const SCI_CONTROLS_STYLE_DISABLED = 0x0004; // grayed out buttons
export const SCI_CONTROLS_STYLE_SELECTED = 0x0008; // widgets surrounded by a frame

// Control types
export const SCI_CONTROLS_TYPE_BUTTON = 1;
export const SCI_CONTROLS_TYPE_TEXT = 2;
export const SCI_CONTROLS_TYPE_TEXTEDIT = 3;
export const SCI_CONTROLS_TYPE_ICON = 4;
export const SCI_CONTROLS_TYPE_LIST = 6;
export const SCI_CONTROLS_TYPE_LIST_ALIAS = 7;
export const SCI_CONTROLS_TYPE_DUMMY = 10;

const controlListUpArrow = '\x18';
const controlListDownArrow = '\x19';

/**
 * Controls class, handles drawing of controls in SCI16 (SCI0-SCI1.1) games
 */
export class GfxControls16 {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;

    // Textedit-Control related
    this._texteditCursorRect = new Rect();
    this._texteditCursorVisible = false;
    this._texteditBlinkTime = 0;
  }

  /**
   * @param {Rect} rect
   * @param {string[]} entries
   */
  drawListControl(rect, obj, maxChars, count, entries, fontId, upperPos, cursorPos, isAlias) {
    const { ports, paint16, text16 } = this.gfx;
    const workerRect = Rect.from(rect);
    const oldFontId = text16.GetFontId();
    const oldPenColor = ports._curPort.penClr;

    // draw basic window
    paint16.eraseRect(workerRect);
    workerRect.grow(1);
    paint16.frameRect(workerRect);

    // draw UP/DOWN arrows
    //  we draw UP arrow one pixel lower than sierra did, because it looks nicer. Also the DOWN arrow has one pixel
    //  line inbetween as well
    // They "fixed" this in SQ4 by having the arrow character start one pixel line later, we don't adjust there
    if (this.gfx.s.gameId !== 'sq4') workerRect.top++;
    text16.Box(controlListUpArrow, 0, false, workerRect, SCI_TEXT16_ALIGNMENT_CENTER, 0);
    workerRect.top = workerRect.bottom - 10;
    text16.Box(controlListDownArrow, 0, false, workerRect, SCI_TEXT16_ALIGNMENT_CENTER, 0);

    // Draw inner lines
    workerRect.top = rect.top + 9;
    workerRect.bottom -= 10;
    paint16.frameRect(workerRect);
    workerRect.grow(-1);

    text16.SetFont(fontId);
    const fontSize = ports._curPort.fontHeight;
    ports.penColor(ports._curPort.penClr); ports.backColor(ports._curPort.backClr);
    workerRect.bottom = workerRect.top + fontSize;
    const lastYpos = rect.bottom - fontSize;

    // Write actual text
    for (let i = upperPos; i < count; i++) {
      paint16.eraseRect(workerRect);
      const listEntry = entries[i];
      if (listEntry.length) {
        ports.moveTo(workerRect.left, workerRect.top);
        text16.Draw(listEntry, 0, Math.min(maxChars, listEntry.length), oldFontId, oldPenColor);
        if (!isAlias && i === cursorPos) paint16.invertRect(workerRect);
      }
      workerRect.translate(0, fontSize);
      if (workerRect.bottom > lastYpos) break;
    }

    text16.SetFont(oldFontId);
  }

  /** Shows the edit cursor: inverts the character cell at `curPos` of `text` in `rect`. */
  texteditCursorDraw(rect, text, curPos) {
    const { paint16, text16 } = this.gfx;
    if (!this._texteditCursorVisible) {
      const font = text16._font;
      let textWidth = 0;
      for (let i = 0; i < curPos; i++) textWidth += font.getCharWidth(charAt(text, i));
      this._texteditCursorRect.left = rect.left + textWidth;
      this._texteditCursorRect.top = rect.top;
      this._texteditCursorRect.bottom = this._texteditCursorRect.top + font.getHeight();
      this._texteditCursorRect.right = this._texteditCursorRect.left
        + (charAt(text, curPos) === 0 ? 1 : font.getCharWidth(charAt(text, curPos)));
      paint16.invertRect(this._texteditCursorRect);
      paint16.bitsShow(this._texteditCursorRect);
      this._texteditCursorVisible = true;
      this.texteditSetBlinkTime();
    }
  }

  texteditCursorErase() {
    const { paint16 } = this.gfx;
    if (this._texteditCursorVisible) {
      paint16.invertRect(this._texteditCursorRect);
      paint16.bitsShow(this._texteditCursorRect);
      this._texteditCursorVisible = false;
    }
    this.texteditSetBlinkTime();
  }

  texteditSetBlinkTime() {
    this._texteditBlinkTime = this.gfx.s.getMillis() + (30 * 1000 / 60);
  }

  /**
   * kEditControl for a text edit control: applies the key in `eventObject` (0 for none) to the control's
   * text, redraws it, and blinks the cursor.
   */
  kernelTexteditChange(controlObject, eventObject) {
    const gfx = this.gfx;
    const s = gfx.s;
    const { paint16, text16 } = gfx;
    const sel = s.sel;
    let cursorPos = s.readSelector(controlObject, sel.cursor);
    const maxChars = s.readSelector(controlObject, sel.max);
    const textReference = s.readSelector(controlObject, sel.text);
    let eventKey = 0;
    let modifiers = 0;
    let textChanged = false;
    let textAddChar = false;

    if (!textReference) throw new Error('kEditControl called on object that doesn\'t have a text reference');
    let text = s.heap.getString(textReference);

    const oldCursorPos = cursorPos;

    if (eventObject) {
      const textSize = text.length;
      const eventType = s.readSelector(eventObject, sel.type);

      switch (eventType) {
      case kSciEvent.MousePress:
        // TODO: Implement mouse support for cursor change
        break;
      case kSciEvent.KeyDown:
        eventKey = s.readSelector(eventObject, sel.message);
        modifiers = s.readSelector(eventObject, sel.modifiers);
        switch (eventKey) {
        case kSciKey.Backspace:
          if (cursorPos > 0) {
            cursorPos--; text = text.substring(0, cursorPos) + text.substring(cursorPos + 1);
            textChanged = true;
          }
          break;
        case kSciKey.Delete:
          if (cursorPos < textSize) {
            text = text.substring(0, cursorPos) + text.substring(cursorPos + 1);
            textChanged = true;
          }
          break;
        case kSciKey.Home:
          cursorPos = 0; textChanged = true;
          break;
        case kSciKey.End:
          cursorPos = textSize; textChanged = true;
          break;
        case kSciKey.Left:
          if (cursorPos > 0) {
            cursorPos--; textChanged = true;
          }
          break;
        case kSciKey.Right:
          if (cursorPos + 1 <= textSize) {
            cursorPos++; textChanged = true;
          }
          break;
        case kSciKey.Etx:
          if (modifiers & kSciKeyMod.Ctrl) {
            // Control-C erases the whole line
            cursorPos = 0; text = '';
            textChanged = true;
          }
          break;
        default:
          if ((modifiers & kSciKeyMod.Ctrl) && eventKey === 99) {
            // Control-C in earlier SCI games (SCI0 - SCI1 middle)
            // Control-C erases the whole line
            cursorPos = 0; text = '';
            textChanged = true;
          } else if (eventKey > 31 && eventKey < 256 && textSize < maxChars) {
            // insert pressed character
            textAddChar = true;
            textChanged = true;
          }
          break;
        }
        break;
      default:
        break;
      }
    }

    // Vocabulary::checkAltInput (accented input of the multilingual games), when the game has a parser:
    // checkAltInput(text, cursorPos) returns { changed, text, cursorPos }.
    const checkAltInput = () => {
      const vocabulary = s.vocabulary;
      if (!vocabulary || typeof vocabulary.checkAltInput !== 'function') return false;
      const result = vocabulary.checkAltInput(text, cursorPos);
      if (!result || !result.changed) return false;
      text = result.text;
      cursorPos = result.cursorPos;
      return true;
    };

    if (!textChanged && oldCursorPos !== cursorPos) textChanged = checkAltInput();

    if (textChanged) {
      const oldFontId = text16.GetFontId();
      const fontId = s.readSelector(controlObject, sel.font);
      const rect = gfx.compare.getNSRect(controlObject);

      text16.SetFont(fontId);
      if (textAddChar) {
        // We check if we are really able to add the new char
        let textWidth = 0;
        for (let i = 0; i < text.length; i++) textWidth += text16._font.getCharWidth(charAt(text, i));
        textWidth += text16._font.getCharWidth(eventKey);

        // Does it fit?
        if (textWidth >= rect.width()) {
          text16.SetFont(oldFontId);
          return;
        }

        text = text.substring(0, cursorPos) + String.fromCharCode(eventKey) + text.substring(cursorPos);
        cursorPos++;

        // Note: the following checkAltInput call might make the text
        // too wide to fit, but SSCI fails to check that too.
      }
      checkAltInput();
      this.texteditCursorErase();
      paint16.eraseRect(rect);
      text16.Box(text, 0, false, rect, SCI_TEXT16_ALIGNMENT_LEFT, -1);
      paint16.bitsShow(rect);
      this.texteditCursorDraw(rect, text, cursorPos);
      text16.SetFont(oldFontId);
      // Write back string
      s.heap.setString(textReference, text);
    } else if (s.getMillis() >= this._texteditBlinkTime) {
      paint16.invertRect(this._texteditCursorRect);
      paint16.bitsShow(this._texteditCursorRect);
      this._texteditCursorVisible = !this._texteditCursorVisible;
      this.texteditSetBlinkTime();
    }

    s.writeSelector(controlObject, sel.cursor, cursorPos);
  }

  getPicNotValid() {
    const screen = this.gfx.screen;
    if (this.gfx.s.sciVersion >= SciVersion.V1_1) return screen._picNotValidSci11;
    return screen._picNotValid;
  }

  /**
   * @param {Rect} rect the control's rect in the current port
   * @param {boolean} hilite only invert the control (kHiliteControl)
   */
  kernelDrawButton(rect, obj, text, languageSplitter, fontId, style, hilite) {
    const { ports, paint16, text16 } = this.gfx;
    const s = this.gfx.s;
    rect = Rect.from(rect);

    if (!hilite) {
      let sci0EarlyPen = 0;
      let sci0EarlyBack = 0;
      if (s.sciVersion === SciVersion.V0_EARLY) {
        // SCI0early actually used hardcoded green/black buttons instead of using the port colors
        sci0EarlyPen = ports._curPort.penClr;
        sci0EarlyBack = ports._curPort.backClr;
        ports.penColor(0);
        ports.backColor(2);
      }
      rect.grow(1);
      paint16.eraseRect(rect);
      paint16.frameRect(rect);

      rect.grow(-2);
      ports.textGreyedOutput(!(style & SCI_CONTROLS_STYLE_ENABLED));

      text16.Box(text, languageSplitter, false, rect, SCI_TEXT16_ALIGNMENT_CENTER, fontId);
      ports.textGreyedOutput(false);

      rect.grow(1);
      if (style & SCI_CONTROLS_STYLE_SELECTED) paint16.frameRect(rect);
      if (!this.getPicNotValid()) {
        rect.grow(1);
        paint16.bitsShow(rect);
      }

      if (s.sciVersion === SciVersion.V0_EARLY) {
        ports.penColor(sci0EarlyPen);
        ports.backColor(sci0EarlyBack);
      }
    } else {
      // SCI0early used xor to invert button rectangles resulting in pink/white buttons
      if (s.sciVersion === SciVersion.V0_EARLY) paint16.invertRectViaXOR(rect);
      else paint16.invertRect(rect);
      paint16.bitsShow(rect);
    }
  }

  kernelDrawText(rect, obj, text, languageSplitter, fontId, alignment, style, hilite) {
    const { paint16, text16 } = this.gfx;
    rect = Rect.from(rect);

    if (!hilite) {
      rect.grow(1);
      paint16.eraseRect(rect);
      rect.grow(-1);
      text16.Box(text, languageSplitter, false, rect, alignment, fontId);
      if (style & SCI_CONTROLS_STYLE_SELECTED) paint16.frameRect(rect);

      if (!this.getPicNotValid()) paint16.bitsShow(rect);
    } else {
      // SCI0early used xor to invert button rectangles resulting in pink/white buttons
      if (this.gfx.s.sciVersion === SciVersion.V0_EARLY) paint16.invertRectViaXOR(rect);
      else paint16.invertRect(rect);
      paint16.bitsShow(rect);
    }
  }

  kernelDrawTextEdit(rect, obj, text, languageSplitter, fontId, mode, style, cursorPos, maxChars, hilite) {
    const { ports, paint16, text16 } = this.gfx;
    rect = Rect.from(rect);
    const textRect = rect.clone();
    const oldFontId = text16.GetFontId();

    rect.grow(1);
    this._texteditCursorVisible = false;
    this.texteditCursorErase();
    paint16.eraseRect(rect);
    text16.Box(text, languageSplitter, false, textRect, SCI_TEXT16_ALIGNMENT_LEFT, fontId);
    paint16.frameRect(rect);
    if (style & SCI_CONTROLS_STYLE_SELECTED) {
      text16.SetFont(fontId);
      rect.grow(-1);
      this.texteditCursorDraw(rect, text, cursorPos);
      text16.SetFont(oldFontId);
      rect.grow(1);
    }
    if (!this.getPicNotValid()) paint16.bitsShow(rect);

    ports.setActiveWindowHasEditText();
  }

  kernelDrawIcon(rect, obj, viewId, loopNo, celNo, priority, style, hilite) {
    const { paint16 } = this.gfx;
    if (!hilite) {
      paint16.drawCelAndShow(viewId, loopNo, celNo, rect.left, rect.top, priority, 0);
      if (style & 0x20) paint16.frameRect(rect);
      if (!this.getPicNotValid()) paint16.bitsShow(rect);
    } else {
      // SCI0early used xor to invert button rectangles resulting in pink/white buttons
      if (this.gfx.s.sciVersion === SciVersion.V0_EARLY) paint16.invertRectViaXOR(rect);
      else paint16.invertRect(rect);
      paint16.bitsShow(rect);
    }
  }

  /**
   * @param {Rect} rect
   * @param {number} maxChars characters shown of each entry
   * @param {number} count number of entries
   * @param {string[]} entries
   * @param {number} upperPos index of the first visible entry
   * @param {number} cursorPos index of the selected entry
   * @param {boolean} isAlias a list without selection bar (type 7)
   */
  kernelDrawList(rect, obj, maxChars, count, entries, fontId, style, upperPos, cursorPos, isAlias, hilite) {
    const { paint16 } = this.gfx;
    if (!hilite) {
      rect = Rect.from(rect);
      this.drawListControl(rect, obj, maxChars, count, entries, fontId, upperPos, cursorPos, isAlias);
      rect.grow(1);
      if (isAlias && (style & SCI_CONTROLS_STYLE_SELECTED)) paint16.frameRect(rect);
      if (!this.getPicNotValid()) paint16.bitsShow(rect);
    }
  }

  // ---- save games

  saveState() {
    return {
      texteditCursorRect: {
        left: this._texteditCursorRect.left,
        top: this._texteditCursorRect.top,
        right: this._texteditCursorRect.right,
        bottom: this._texteditCursorRect.bottom,
      },
      texteditCursorVisible: this._texteditCursorVisible,
    };
  }

  loadState(state) {
    this._texteditCursorRect = Rect.from(state.texteditCursorRect);
    this._texteditCursorVisible = state.texteditCursorVisible;
    this._texteditBlinkTime = 0;
  }
}

// GfxMenu: the pull-down menu bar and the status line of SCI0 - SCI1 games.
// Ported from ScummVM engines/sci/graphics/menu.cpp / menu.h (no right-to-left layout).
//
// kernelSelect() and the two interactive loops are generators: they wait for events with
// `yield s.delay(...)` where ScummVM sleeps.

import {
  Rect, Point, charAt, kSciEvent, kSciKey, kSciKeyMod,
  GFX_SCREEN_MASK_VISUAL,
} from './helpers.js';
import { strSplit } from './text16.js';

export const SCI_MENU_ATTRIBUTE_SAID = 0x6d;
export const SCI_MENU_ATTRIBUTE_TEXT = 0x6e;
export const SCI_MENU_ATTRIBUTE_KEYPRESS = 0x6f;
export const SCI_MENU_ATTRIBUTE_ENABLED = 0x70;
export const SCI_MENU_ATTRIBUTE_TAG = 0x71;

export const SCI_MENU_REPLACE_ONCONTROL = 0x03;
export const SCI_MENU_REPLACE_ONALT = 0x02;
export const SCI_MENU_REPLACE_ONFUNCTION = 0x46; // 'F'

function tolower(c) {
  return c >= 0x41 && c <= 0x5a ? c + 0x20 : c;
}

function toupper(c) {
  return c >= 0x61 && c <= 0x7a ? c - 0x20 : c;
}

/** C's atoi on a one-char-per-byte string, starting at `pos`. */
function atoi(text, pos) {
  let c = charAt(text, pos);
  while (c === 0x20 || (c >= 0x09 && c <= 0x0d)) c = charAt(text, ++pos);
  let sign = 1;
  if (c === 0x2d || c === 0x2b) {
    if (c === 0x2d) sign = -1;
    c = charAt(text, ++pos);
  }
  let value = 0;
  while (c >= 0x30 && c <= 0x39) {
    value = value * 10 + (c - 0x30);
    c = charAt(text, ++pos);
  }
  return sign * value;
}

function makeMenuEntry(id) {
  return { id, text: '', textSplit: '', textWidth: 0 };
}

function makeMenuItemEntry(menuId, id) {
  return {
    menuId,
    id,
    enabled: true,
    tag: 0,
    keyPress: 0,
    keyModifier: 0,
    separatorLine: false,
    /** heap address of a said spec, 0 for none */
    saidVmPtr: 0,
    text: '',
    textSplit: '',
    /** heap address of the item's text */
    textVmPtr: 0,
    textWidth: 0,
    textRightAligned: '',
    textRightAlignedWidth: 0,
  };
}

/**
 * Menu class, handles game pulldown menu for SCI16 (SCI0-SCI1.1) games
 */
export class GfxMenu {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;

    /** saved-bits handles of what the open menu and the menu bar cover; 0 = none */
    this._menuSaveHandle = 0;
    this._barSaveHandle = 0;
    this._oldPort = null;
    this._mouseOldState = false;
    this._menuRect = new Rect();

    this._list = [];
    this._itemList = [];
    this._curMenuId = 1;
    this._curItemId = 1;

    /** Said-spec matcher for menu items with a said attribute, installed by createGfx(). */
    this.said = null;

    this.reset();
  }

  reset() {
    this._list = [];
    this._itemList = [];

    // We actually set active item in here and remember last selection of the
    // user. Sierra SCI always defaulted to first item every time menu was
    // called via ESC, we don't follow that logic.
    this._curMenuId = 1;
    this._curItemId = 1;
  }

  /**
   * kAddMenu: adds a menu to the bar.
   * @param {string} title
   * @param {string} content the items: "Item 1`^a :Item 2=5:--!" ...
   *   `:` ends an item, `` ` `` starts the right-aligned key text, `^x` Ctrl-x, `@x` Alt-x, `#n` function key
   *   n (after the `` ` ``), `=n` sets the tag, and an item made of `-`, `!` and spaces is a separator line
   * @param {number} contentVmPtr heap address of `content` (kGetMenu returns pointers into it)
   */
  kernelAddEntry(title, content, contentVmPtr) {
    let itemCount = 0;
    const chars = Array.from(content, (ch) => ch.charCodeAt(0) & 0xff);
    const contentSize = chars.length;
    const contentString = () => String.fromCharCode(...chars);

    // Sierra SCI starts with id 1, so we do so as well
    const menuEntry = makeMenuEntry(this._list.length + 1);
    menuEntry.text = title;
    this._list.push(menuEntry);

    let curPos = 0;
    const listSize = this._list.length;

    do {
      itemCount++;
      const itemEntry = makeMenuItemEntry(listSize, itemCount);

      const beginPos = curPos;

      // Now go through the content till we find end-marker and collect data about it.
      // ':' is an end-marker for each item.
      let tagPos = 0;
      let rightAlignedPos = 0;
      let controlPos = 0;
      let altPos = 0;
      let functionPos = 0;
      while (curPos < contentSize && chars[curPos] !== 0x3a) {
        switch (chars[curPos]) {
        case 0x3d: // '=': Set tag
          // Special case for normal animation speed - they use right
          // aligned "=" for that one, so we ignore it as being recognized
          // as tag marker.
          if (rightAlignedPos === curPos - 1) break;
          if (tagPos) throw new Error('A menu item has more than one tag marker (=)');
          tagPos = curPos;
          break;
        case 0x60: // '`': Right-aligned
          // SQ3 Russian translation has two consecutive ` characters. SSCI tolerated this.
          rightAlignedPos = curPos;
          break;
        case 0x5e: // '^': Ctrl-prefix
          if (controlPos) throw new Error('A menu item has more than one control marker (^)');
          controlPos = curPos;
          break;
        case 0x40: // '@': Alt-prefix
          if (altPos) throw new Error('A menu item has more than one alt marker (@)');
          altPos = curPos;
          break;
        case 0x23: // '#': Function-prefix
          // #G is used as language separator (SQ3 German Amiga) so only
          //  treat # as a function prefix once ` has been reached
          if (rightAlignedPos) {
            if (functionPos) throw new Error('A menu item has more than one function key marker (#)');
            functionPos = curPos;
          }
          break;
        default:
          break;
        }
        curPos++;
      }
      const endPos = curPos;

      // Control/Alt/Function key mapping...
      if (controlPos) {
        chars[controlPos] = SCI_MENU_REPLACE_ONCONTROL;
        itemEntry.keyModifier = kSciKeyMod.Ctrl;
        const tempPos = controlPos + 1;
        if (tempPos >= contentSize) throw new Error('A menu item ends with a control marker (^)');
        itemEntry.keyPress = tolower(chars[tempPos]);
        chars[tempPos] = toupper(chars[tempPos]);
      }
      if (altPos) {
        chars[altPos] = SCI_MENU_REPLACE_ONALT;
        itemEntry.keyModifier = kSciKeyMod.Alt;
        const tempPos = altPos + 1;
        if (tempPos >= contentSize) throw new Error('A menu item ends with an alt marker (@)');
        itemEntry.keyPress = tolower(chars[tempPos]);
        chars[tempPos] = toupper(chars[tempPos]);
      }
      if (functionPos) {
        // "#1" => "F1". Needs extra handling for F10; see below.
        chars[functionPos] = SCI_MENU_REPLACE_ONFUNCTION;
        const tempPos = functionPos + 1;
        if (tempPos >= contentSize) throw new Error('A menu item ends with a function key marker (#)');
        itemEntry.keyPress = chars[tempPos];
        switch (chars[functionPos + 1]) {
        case 0x31: itemEntry.keyPress = kSciKey.F1; break;
        case 0x32: itemEntry.keyPress = kSciKey.F2; break;
        case 0x33: itemEntry.keyPress = kSciKey.F3; break;
        case 0x34: itemEntry.keyPress = kSciKey.F4; break;
        case 0x35: itemEntry.keyPress = kSciKey.F5; break;
        case 0x36: itemEntry.keyPress = kSciKey.F6; break;
        case 0x37: itemEntry.keyPress = kSciKey.F7; break;
        case 0x38: itemEntry.keyPress = kSciKey.F8; break;
        case 0x39: itemEntry.keyPress = kSciKey.F9; break;
        case 0x30: itemEntry.keyPress = kSciKey.F10; break;
        default:
          throw new Error('A menu item names a function key that does not exist');
        }
      }

      // Now get all strings
      let tempPos = endPos;
      if (rightAlignedPos) {
        tempPos = rightAlignedPos;
      } else if (tagPos) {
        tempPos = tagPos;
      }
      curPos = beginPos;
      let separatorCount = 0;
      while (curPos < tempPos) {
        switch (chars[curPos]) {
        case 0x21: // '!'
        case 0x2d: // '-'
        case 0x20: // ' '
          separatorCount++;
          break;
        case 0x25: // '%'
        case 0x23: // '#'
          // Some multilingual sci01 games use e.g. '--!%G--!' (which doesn't really make sense)
          separatorCount += 2;
          curPos++;
          break;
        default:
          break;
        }
        curPos++;
      }
      if (separatorCount === tempPos - beginPos) {
        itemEntry.separatorLine = true;
      } else {
        // We don't strSplit here, because multilingual SCI01 support
        // language switching on the fly, so we have to do this every time
        // the menu is called.
        itemEntry.text = contentString().substring(beginPos, tempPos);

        // LSL6 uses "Ctrl-" prefix string instead of ^ like all the other games do
        const ctrlPos = itemEntry.text.indexOf('Ctrl-');
        if (ctrlPos >= 0) {
          itemEntry.keyModifier = kSciKeyMod.Ctrl;
          itemEntry.keyPress = tolower(charAt(itemEntry.text, ctrlPos + 5));
        }
      }
      itemEntry.textVmPtr = (contentVmPtr + beginPos) & 0xffff;

      if (rightAlignedPos) {
        rightAlignedPos++;
        tempPos = endPos;
        // some games have tagPos in front of right rightAlignedPos
        // some have it the other way... (qfg1ega)
        if (tagPos && tagPos >= rightAlignedPos) tempPos = tagPos;
        itemEntry.textRightAligned = contentString().substring(rightAlignedPos, tempPos);
        // Remove ending space, if there is one. Strangely sometimes there
        // are lone spaces at the end in some games
        if (itemEntry.textRightAligned.endsWith(' ')) itemEntry.textRightAligned = itemEntry.textRightAligned.slice(0, -1);
        // - and + are used sometimes for volume control/animation speed,
        // = sometimes for animation speed
        if (itemEntry.textRightAligned === '-') {
          itemEntry.keyPress = 0x2d;
        } else if (itemEntry.textRightAligned === '+') {
          itemEntry.keyPress = 0x2b;
        } else if (itemEntry.textRightAligned === '=') {
          itemEntry.keyPress = 0x3d;
        }

        // Handle "F10". The parser built the keypress text from the menu string
        // in place by replacing each control character with a display character.
        // This assumed that the display text never exceeds the control text, but
        // this is not the case for "#0" => "F10", so it must be patched.
        if (itemEntry.keyPress === kSciKey.F10) {
          const f10Pos = itemEntry.textRightAligned.indexOf('F0');
          if (f10Pos >= 0) {
            itemEntry.textRightAligned = `${itemEntry.textRightAligned.substring(0, f10Pos + 1)}1${itemEntry.textRightAligned.substring(f10Pos + 1)}`;
          }
        }
      }

      if (tagPos) {
        // (sic: ScummVM reads the number after the function key marker, not after the tag marker)
        tempPos = functionPos + 1;
        if (tempPos >= contentSize) throw new Error('A menu item ends with a tag marker (=)');
        itemEntry.tag = atoi(contentString(), tempPos) & 0xffff;
      }

      curPos = endPos + 1;

      this._itemList.push(itemEntry);
    } while (curPos < contentSize);
  }

  findItem(menuId, itemId) {
    for (const listEntry of this._itemList) {
      if (listEntry.menuId === menuId && listEntry.id === itemId) return listEntry;
    }
    return null;
  }

  /**
   * kSetMenu: changes one attribute of a menu item.
   * @param {number} value for the said spec and the text a heap address, else a number
   */
  kernelSetAttribute(menuId, itemId, attributeId, value) {
    const itemEntry = this.findItem(menuId, itemId);

    if (!itemEntry) {
      // PQ2 demo calls this, for example, but has no menus. Some SCI fan games (Al Pond 2, Aquarius)
      // call this too on non-existent menu items. The original interpreter ignored these as well.
      return;
    }

    switch (attributeId) {
    case SCI_MENU_ATTRIBUTE_ENABLED:
      itemEntry.enabled = value !== 0;
      break;
    case SCI_MENU_ATTRIBUTE_SAID:
      itemEntry.saidVmPtr = value;
      break;
    case SCI_MENU_ATTRIBUTE_TEXT:
      itemEntry.text = this.gfx.s.heap.getString(value);
      itemEntry.textVmPtr = value;
      // We assume here that no script ever creates a separatorLine dynamically
      break;
    case SCI_MENU_ATTRIBUTE_KEYPRESS:
      itemEntry.keyPress = tolower(value);
      itemEntry.keyModifier = 0;
      break;
    case SCI_MENU_ATTRIBUTE_TAG:
      itemEntry.tag = value;
      break;
    default:
      // Happens when loading a game in LSL3 - attribute 1A
      this.gfx.s.warn(`SetMenu: unsupported attribute 0x${attributeId.toString(16)}`);
    }
  }

  /** kGetMenu: one attribute of a menu item. */
  kernelGetAttribute(menuId, itemId, attributeId) {
    const itemEntry = this.findItem(menuId, itemId);
    if (!itemEntry) {
      this.gfx.s.warn(`GetMenu: there is no menu item ${menuId}:${itemId}`);
      return 0;
    }
    switch (attributeId) {
    case SCI_MENU_ATTRIBUTE_ENABLED:
      if (itemEntry.enabled) return 1;
      break;
    case SCI_MENU_ATTRIBUTE_SAID:
      return itemEntry.saidVmPtr;
    case SCI_MENU_ATTRIBUTE_TEXT:
      return itemEntry.textVmPtr;
    case SCI_MENU_ATTRIBUTE_KEYPRESS:
      return itemEntry.keyPress;
    case SCI_MENU_ATTRIBUTE_TAG:
      return itemEntry.tag;
    default:
      this.gfx.s.warn(`GetMenu: unsupported attribute 0x${attributeId.toString(16)}`);
    }
    return 0;
  }

  /** Draws the menu titles into the menu bar (the menu port must be current). */
  drawBar() {
    const { ports, paint16, text16, screen } = this.gfx;

    // Hardcoded black on white and a black line afterwards
    paint16.fillRect(ports._menuBarRect, 1, screen.getColorWhite());
    paint16.fillRect(ports._menuLine, 1, 0);
    ports.penColor(0);
    ports.moveTo(8, 1);

    for (const listEntry of this._list) text16.DrawString(listEntry.textSplit);
  }

  /** This helper calculates all text widths for all menus (only) */
  calculateMenuWidth() {
    const s = this.gfx.s;
    for (const menuEntry of this._list) {
      menuEntry.textSplit = strSplit(s, menuEntry.text, null);
      menuEntry.textWidth = this.gfx.text16.StringWidth(menuEntry.textSplit, 0).textWidth;
    }
  }

  /** This helper calculates all text widths for all menus/items */
  calculateMenuAndItemWidth() {
    const s = this.gfx.s;
    const text16 = this.gfx.text16;

    this.calculateMenuWidth();

    for (const itemEntry of this._itemList) {
      // Split the text now for multilingual SCI01 games
      itemEntry.textSplit = strSplit(s, itemEntry.text, null);
      itemEntry.textWidth = text16.StringWidth(itemEntry.textSplit, 0).textWidth;
      itemEntry.textRightAlignedWidth = text16.StringWidth(itemEntry.textRightAligned, 0).textWidth;
    }
  }

  /**
   * kMenuSelect: matches an event against the menu. A key press or a typed sentence selects the item bound
   * to it; Esc opens the menu for the keyboard, a click on the menu bar opens it for the mouse.
   * A generator: `const result = yield* menu.kernelSelect(eventObject, pauseSound)`.
   * @param {number} eventObject heap address of the event object
   * @param {boolean} pauseSound pause all sounds while the menu is open
   * @returns {number} (menu id << 8) | item id of the selected item, 0 for none
   */
  *kernelSelect(eventObject, pauseSound) {
    const gfx = this.gfx;
    const s = gfx.s;
    const sel = s.sel;
    const eventType = s.readSelector(eventObject, sel.type);
    let keyPress;
    let keyModifier;
    let itemEntry = null;
    let forceClaimed = false;

    switch (eventType) {
    case kSciEvent.KeyDown:
      keyPress = s.readSelector(eventObject, sel.message);
      keyModifier = s.readSelector(eventObject, sel.modifiers);

      // ASCII control characters are put in the `message` field when
      // Ctrl+<key> is pressed, but this kMenuSelect implementation matches
      // on modifier + printable character, so we must convert the control
      // characters to their lower-case latin printed equivalents
      if ((keyModifier & kSciKeyMod.NonSticky) === kSciKeyMod.Ctrl && keyPress > 0 && keyPress < 27) {
        keyPress += 96;
      }

      switch (keyPress) {
      case 0:
        break;
      case kSciKey.Esc:
        this.interactiveStart(pauseSound);
        itemEntry = yield* this.interactiveWithKeyboard();
        this.interactiveEnd(pauseSound);
        forceClaimed = true;
        break;
      default:
        itemEntry = null;
        for (const entry of this._itemList) {
          // Tab and Ctrl+I share the same ASCII character, but this
          // method also checks the modifier (whereas SSCI looked only at
          // the character), so a Tab keypress must be converted here
          // to Ctrl+I or the modifier check will fail and the Tab key
          // won't do anything. (This is also why Ctrl+I and Ctrl+Shift+I
          // would both bring up the inventory in SSCI QFG1EGA)
          if (keyPress === kSciKey.Tab) {
            keyModifier = kSciKeyMod.Ctrl;
            keyPress = 0x69; // 'i'
          }

          // We need to isolate the lower byte when checking modifiers
          // because of a keyboard driver bug (see engine/kevent.cpp /
          // kGetEvent)
          keyModifier &= 0xff;

          if (entry.keyPress === keyPress && entry.keyModifier === keyModifier && entry.enabled) {
            itemEntry = entry;
            break;
          }
        }
      }
      break;

    case kSciEvent.Said:
      for (const entry of this._itemList) {
        if (entry.saidVmPtr && entry.enabled && this._said(entry.saidVmPtr)) {
          itemEntry = entry;
          break;
        }
      }
      break;

    case kSciEvent.MousePress: {
      const mousePosition = new Point();
      mousePosition.x = s.readSelectorSigned(eventObject, sel.x);
      mousePosition.y = s.readSelectorSigned(eventObject, sel.y);
      if (mousePosition.y < 10) {
        this.interactiveStart(pauseSound);
        itemEntry = yield* this.interactiveWithMouse();
        this.interactiveEnd(pauseSound);
        forceClaimed = true;
      }
      break;
    }

    default:
      break;
    }

    if (this._menuSaveHandle) {
      gfx.paint16.bitsRestore(this._menuSaveHandle);
      // Display line inbetween menubar and actual menu
      const menuLine = this._menuRect.clone();
      menuLine.bottom = menuLine.top + 1;
      gfx.paint16.bitsShow(menuLine);
      gfx.paint16.kernelGraphRedrawBox(this._menuRect);
      this._menuSaveHandle = 0;
    }
    if (this._barSaveHandle) {
      gfx.paint16.bitsRestore(this._barSaveHandle);
      gfx.paint16.bitsShow(gfx.ports._menuRect);
      this._barSaveHandle = 0;
    }
    if (this._oldPort) {
      gfx.ports.setPort(this._oldPort);
      this._oldPort = null;
    }

    if (itemEntry || forceClaimed) s.writeSelector(eventObject, sel.claimed, 1);
    if (itemEntry) return (itemEntry.menuId << 8) | itemEntry.id;
    return 0;
  }

  /**
   * Does the sentence the parser holds match the said spec at `saidVmPtr`? (ScummVM's said() != SAID_NO_MATCH.)
   * The matcher is the parser's; createGfx() installs it as `this.said`: (heap address) => boolean.
   */
  _said(saidVmPtr) {
    return typeof this.said === 'function' ? !!this.said(saidVmPtr) : false;
  }

  interactiveGetItem(menuId, itemId, menuChanged) {
    let firstItemEntry = null;
    let lastItemEntry = null;

    // Fixup menuId if needed
    if (menuId > this._list.length) menuId = 1;
    if (menuId === 0) menuId = this._list.length;
    for (const itemEntry of this._itemList) {
      if (itemEntry.menuId === menuId) {
        if (itemEntry.id === itemId) return itemEntry;
        if (!firstItemEntry) firstItemEntry = itemEntry;
        if (!lastItemEntry || itemEntry.id > lastItemEntry.id) lastItemEntry = itemEntry;
      }
    }
    if (itemId === 0 || menuChanged) return lastItemEntry;
    return firstItemEntry;
  }

  /** Closes the open menu (if any) and opens menu `newMenuId`, inverting both titles on the bar. */
  drawMenu(oldMenuId, newMenuId) {
    const { ports, paint16, text16, screen } = this.gfx;
    const menuTextRect = new Rect();
    let listNr = 0;
    let maxTextWidth = 0;
    let maxTextRightAlignedWidth = 0;

    // Remove menu, if one is displayed
    if (this._menuSaveHandle) {
      paint16.bitsRestore(this._menuSaveHandle);
      // Display line inbetween menubar and actual menu
      const menuLine = this._menuRect.clone();
      menuLine.bottom = menuLine.top + 1;
      paint16.bitsShow(menuLine);
      paint16.kernelGraphRedrawBox(this._menuRect);
    }

    // First calculate rect of menu and also invert old and new menu text
    this._menuRect.top = ports._menuBarRect.bottom;
    menuTextRect.top = ports._menuBarRect.top;
    menuTextRect.bottom = ports._menuBarRect.bottom;
    menuTextRect.left = 7;
    menuTextRect.right = 7;
    for (const listEntry of this._list) {
      listNr++;
      menuTextRect.left = menuTextRect.right;
      menuTextRect.right += listEntry.textWidth;
      if (listNr === newMenuId) this._menuRect.left = menuTextRect.left;
      if (listNr === newMenuId || listNr === oldMenuId) {
        menuTextRect.translate(1, 0);
        paint16.invertRect(menuTextRect);
        menuTextRect.translate(-1, 0);
      }
    }
    paint16.bitsShow(ports._menuBarRect);

    this._menuRect.bottom = this._menuRect.top + 2;
    for (const listItemEntry of this._itemList) {
      if (listItemEntry.menuId === newMenuId) {
        this._menuRect.bottom += ports._curPort.fontHeight;
        maxTextWidth = Math.max(maxTextWidth, listItemEntry.textWidth);
        maxTextRightAlignedWidth = Math.max(maxTextRightAlignedWidth, listItemEntry.textRightAlignedWidth);
      }
    }
    this._menuRect.right = this._menuRect.left + 16 + 4 + 2;
    this._menuRect.right += maxTextWidth + maxTextRightAlignedWidth;
    if (!maxTextRightAlignedWidth) this._menuRect.right -= 5;

    // If part of menu window is outside the screen, move it into the screen
    // (this happens in multilingual sq3 and lsl3).
    if (this._menuRect.right > screen.getWidth()) {
      this._menuRect.translate(-(this._menuRect.right - screen.getWidth()), 0);
    }

    // Save background
    this._menuSaveHandle = paint16.bitsSave(this._menuRect, GFX_SCREEN_MASK_VISUAL);

    // Do the drawing
    paint16.fillRect(this._menuRect, GFX_SCREEN_MASK_VISUAL, 0);
    this._menuRect.left++; this._menuRect.right--; this._menuRect.bottom--;
    paint16.fillRect(this._menuRect, GFX_SCREEN_MASK_VISUAL, screen.getColorWhite());

    this._menuRect.left += 8;
    let topPos = this._menuRect.top + 1;
    for (const listItemEntry of this._itemList) {
      if (listItemEntry.menuId === newMenuId) {
        if (!listItemEntry.separatorLine) {
          ports.textGreyedOutput(!listItemEntry.enabled);
          ports.moveTo(this._menuRect.left, topPos);
          text16.DrawString(listItemEntry.textSplit);
          ports.moveTo(this._menuRect.right - listItemEntry.textRightAlignedWidth - 5, topPos);
          text16.DrawString(listItemEntry.textRightAligned);
        } else {
          // We dont 100% follow sierra here, we draw the line from left to right. Looks better
          // BTW. SCI1.1 seems to put 2 pixels and then skip one, we don't do this at all (lsl6)
          const pixelPos = new Point();
          pixelPos.y = topPos + (ports._curPort.fontHeight >> 1) - 1;
          pixelPos.x = this._menuRect.left - 7;
          while (pixelPos.x < this._menuRect.right - 1) {
            screen.putPixel(pixelPos.x, pixelPos.y, GFX_SCREEN_MASK_VISUAL, 0, 0, 0);
            pixelPos.x += 2;
          }
        }
        topPos += ports._curPort.fontHeight;
      }
    }
    ports.textGreyedOutput(false);

    // Draw the black line again
    paint16.fillRect(ports._menuLine, 1, 0);

    this._menuRect.left -= 8;
    this._menuRect.left--;
    this._menuRect.right++;
    this._menuRect.bottom++;
    paint16.bitsShow(this._menuRect);
  }

  /** Inverts line `itemId` of the open menu (0: nothing). */
  invertMenuSelection(itemId) {
    const { ports, paint16 } = this.gfx;
    const itemRect = this._menuRect.clone();

    if (itemId === 0) return;

    itemRect.top += (itemId - 1) * ports._curPort.fontHeight + 1;
    itemRect.bottom = itemRect.top + ports._curPort.fontHeight;
    itemRect.left++; itemRect.right--;

    paint16.invertRect(itemRect);
    paint16.bitsShow(itemRect);
  }

  interactiveStart(pauseSound) {
    const cursor = this.gfx.cursor;
    this._mouseOldState = cursor.isVisible();
    cursor.kernelShow();
    if (pauseSound) this._pauseSound(true);
  }

  interactiveEnd(pauseSound) {
    if (pauseSound) this._pauseSound(false);
    if (!this._mouseOldState) this.gfx.cursor.kernelHide();
  }

  /** SoundCommandParser::pauseAll */
  _pauseSound(pause) {
    const sound = this.gfx.s.sound;
    if (sound && typeof sound.pauseAll === 'function') sound.pauseAll(pause);
  }

  /** @returns {number} the id of the menu whose title is under the mouse, 0 for none */
  mouseFindMenuSelection(mousePosition) {
    let curXstart = 8;

    for (const listEntry of this._list) {
      if (mousePosition.x >= curXstart && mousePosition.x < curXstart + listEntry.textWidth) return listEntry.id;
      curXstart += listEntry.textWidth;
    }
    return 0;
  }

  /** @returns {number} the id of the item of the open menu under the mouse, 0 for none */
  mouseFindMenuItemSelection(mousePosition, menuId) {
    let curYstart = 10;
    let itemId = 0;

    if (!menuId) return 0;

    if (mousePosition.x < this._menuRect.left || mousePosition.x >= this._menuRect.right) return 0;

    for (const listItemEntry of this._itemList) {
      if (listItemEntry.menuId === menuId) {
        curYstart += this.gfx.ports._curPort.fontHeight;
        // Found it
        if (!itemId && curYstart > mousePosition.y) itemId = listItemEntry.id;
      }
    }
    return itemId;
  }

  /**
   * The menu opened with Esc: arrow keys move, Enter selects, Esc leaves; the mouse works too.
   * A generator. @returns the selected item entry or null
   */
  *interactiveWithKeyboard() {
    const gfx = this.gfx;
    const s = gfx.s;
    const { ports, paint16, screen } = gfx;
    let newMenuId = this._curMenuId;
    let newItemId = this._curItemId;
    let curItemEntry = this.findItem(this._curMenuId, this._curItemId);
    if (!curItemEntry) curItemEntry = this.interactiveGetItem(this._curMenuId, this._curItemId, false);
    if (!curItemEntry) return null; // no menus at all
    let newItemEntry = curItemEntry;

    // We don't 100% follow Sierra here: we select last item instead of
    // selecting first item of first menu every time. Also sierra sci didn't
    // allow mouse interaction, when menu was activated via keyboard.

    this._oldPort = ports.setPort(ports._menuPort);
    this.calculateMenuAndItemWidth();
    this._barSaveHandle = paint16.bitsSave(ports._menuRect, GFX_SCREEN_MASK_VISUAL);

    ports.penColor(0);
    ports.backColor(screen.getColorWhite());

    this.drawBar();
    this.drawMenu(0, curItemEntry.menuId);
    this.invertMenuSelection(curItemEntry.id);
    paint16.bitsShow(ports._menuRect);
    paint16.bitsShow(this._menuRect);

    for (;;) {
      const curEvent = s.events.getSciEvent(kSciEvent.Any);

      switch (curEvent.type) {
      case kSciEvent.KeyDown: {
        // We don't 100% follow sierra here:
        // - sierra didn't wrap around when changing item id
        // - sierra allowed item id to be 0, which didn't make any sense
        let character = curEvent.character;
        let guard = this._itemList.length + 2; // a menu of separators only would never end the loop
        do {
          switch (character) {
          case kSciKey.Esc:
            this._curMenuId = curItemEntry.menuId; this._curItemId = curItemEntry.id;
            return null;
          case kSciKey.Enter:
            if (curItemEntry.enabled) {
              this._curMenuId = curItemEntry.menuId; this._curItemId = curItemEntry.id;
              return curItemEntry;
            }
            break;
          case kSciKey.Left:
            newMenuId = (newMenuId - 1) & 0xffff;
            newItemId = 1;
            break;
          case kSciKey.Right:
            newMenuId = (newMenuId + 1) & 0xffff;
            newItemId = 1;
            break;
          case kSciKey.Up:
            newItemId = (newItemId - 1) & 0xffff;
            break;
          case kSciKey.Down:
            newItemId = (newItemId + 1) & 0xffff;
            break;
          default:
            break;
          }
          if (newMenuId !== curItemEntry.menuId || newItemId !== curItemEntry.id) {
            // Selection changed, fix up new selection if required
            newItemEntry = this.interactiveGetItem(newMenuId, newItemId, newMenuId !== curItemEntry.menuId);
            newMenuId = newItemEntry.menuId; newItemId = newItemEntry.id;

            // if we do this step again because of a separator line -> don't repeat left/right, but go down
            switch (character) {
            case kSciKey.Left:
            case kSciKey.Right:
              character = kSciKey.Down;
              break;
            default:
              break;
            }
          }
        } while (newItemEntry.separatorLine && --guard > 0);
        if (newMenuId !== curItemEntry.menuId || newItemId !== curItemEntry.id) {
          // paint old and new
          if (newMenuId !== curItemEntry.menuId) {
            // Menu changed, remove cur menu and paint new menu
            this.drawMenu(curItemEntry.menuId, newMenuId);
          } else {
            this.invertMenuSelection(curItemEntry.id);
          }
          this.invertMenuSelection(newItemId);

          curItemEntry = newItemEntry;
        }
        break;
      }

      case kSciEvent.MousePress: {
        const mousePosition = curEvent.mousePos;
        if (mousePosition.y < 10) {
          // Somewhere on the menubar
          newMenuId = this.mouseFindMenuSelection(mousePosition);
          if (newMenuId) {
            newItemId = 1;
            newItemEntry = this.interactiveGetItem(newMenuId, newItemId, newMenuId !== curItemEntry.menuId);
            if (newMenuId !== curItemEntry.menuId) {
              this.drawMenu(curItemEntry.menuId, newMenuId);
            } else {
              this.invertMenuSelection(curItemEntry.id);
            }
            this.invertMenuSelection(newItemId);
            curItemEntry = newItemEntry;
          } else {
            newMenuId = curItemEntry.menuId;
          }
        } else {
          // Somewhere below menubar
          newItemId = this.mouseFindMenuItemSelection(mousePosition, newMenuId);
          if (newItemId) {
            newItemEntry = this.interactiveGetItem(newMenuId, newItemId, false);
            if (newItemEntry.enabled && !newItemEntry.separatorLine) {
              this._curMenuId = newItemEntry.menuId; this._curItemId = newItemEntry.id;
              return newItemEntry;
            }
            newItemEntry = curItemEntry;
          }
          newItemId = curItemEntry.id;
        }
        break;
      }

      case kSciEvent.None:
        yield s.delay(2); // g_sci->sleep(2500 / 1000)
        break;

      case kSciEvent.Quit:
        this._repostQuit();
        return null;

      default:
        break;
      }
    }
  }

  /** The quit request was taken off the event queue by the menu loop: put it back for the game loop. */
  _repostQuit() {
    const events = this.gfx.s.events;
    if (events && typeof events.quit === 'function') events.quit();
  }

  /**
   * Mouse button is currently pressed - we are now interpreting mouse coordinates
   * till mouse button is released. The menu item that is selected at that time is
   * chosen. If no menu item is selected we cancel. No keyboard interaction is
   * allowed, cause that wouldnt make any sense at all.
   * A generator. @returns the selected item entry or null
   */
  *interactiveWithMouse() {
    const gfx = this.gfx;
    const s = gfx.s;
    const { ports, paint16, screen } = gfx;
    let newMenuId = 0;
    let newItemId = 0;
    let curMenuId = 0;
    let curItemId = 0;
    let firstMenuChange = true;
    let curItemEntry = null;

    this._oldPort = ports.setPort(ports._menuPort);
    this.calculateMenuAndItemWidth();
    this._barSaveHandle = paint16.bitsSave(ports._menuRect, GFX_SCREEN_MASK_VISUAL);

    ports.penColor(0);
    ports.backColor(screen.getColorWhite());

    this.drawBar();
    paint16.bitsShow(ports._menuRect);

    for (;;) {
      const curEvent = s.events.getSciEvent(kSciEvent.Any);

      switch (curEvent.type) {
      case kSciEvent.MouseRelease:
        if (curMenuId === 0 || curItemId === 0) return null;
        if (!curItemEntry || !curItemEntry.enabled || curItemEntry.separatorLine) return null;
        return curItemEntry;

      case kSciEvent.None:
        yield s.delay(2); // g_sci->sleep(2500 / 1000)
        break;

      case kSciEvent.Quit:
        // (not in ScummVM, whose quit unwinds the engine: leave the loop when the host asks to stop)
        this._repostQuit();
        return null;

      default:
        break;
      }

      // Find out where mouse is currently pointing to
      const mousePosition = curEvent.mousePos;
      if (mousePosition.y < 10) {
        // Somewhere on the menubar
        newMenuId = this.mouseFindMenuSelection(mousePosition);
        newItemId = 0;
      } else {
        // Somewhere below menubar
        newItemId = this.mouseFindMenuItemSelection(mousePosition, newMenuId);
        curItemEntry = this.interactiveGetItem(curMenuId, newItemId, false);
      }

      if (newItemId !== curItemId) {
        // Item changed
        this.invertMenuSelection(curItemId);
        this.invertMenuSelection(newItemId);
        curItemId = newItemId;
      }

      if (newMenuId !== curMenuId) {
        // Menu changed, remove cur menu and paint new menu
        this.drawMenu(curMenuId, newMenuId);
        if (firstMenuChange) {
          paint16.bitsShow(ports._menuBarRect);
          firstMenuChange = false;
        }
        curMenuId = newMenuId;
      }
    }
  }

  /** kDrawStatus: draws `text` into the status line. */
  kernelDrawStatus(text, colorPen, colorBack) {
    const { ports, paint16, text16 } = this.gfx;
    const oldPort = ports.setPort(ports._menuPort);

    paint16.fillRect(ports._menuBarRect, 1, colorBack);
    ports.penColor(colorPen);
    ports.moveTo(0, 1);
    text16.DrawStatus(text);
    paint16.bitsShow(ports._menuBarRect);
    // Also draw the line under the status bar. Normally, this is never drawn,
    // but we need it to be drawn because Dr. Brain 1 Mac draws over it when
    // it displays the icon bar. SSCI used negative rectangles to erase the
    // area after drawing the icon bar, but this is a much cleaner way of
    // achieving the same effect.
    paint16.fillRect(ports._menuLine, 1, 0);
    paint16.bitsShow(ports._menuLine);
    ports.setPort(oldPort);
  }

  /** kDrawMenuBar: draws the menu bar, or blanks it when `clear` is set. */
  kernelDrawMenuBar(clear) {
    const { ports, paint16 } = this.gfx;
    if (!clear) {
      const oldPort = ports.setPort(ports._menuPort);
      this.calculateMenuWidth();
      this.drawBar();
      paint16.bitsShow(ports._menuBarRect);
      ports.setPort(oldPort);
    } else {
      this.kernelDrawStatus('', 0, 0);
    }
  }

  // ---- save games

  saveState() {
    return {
      list: this._list.map((entry) => ({ ...entry })),
      itemList: this._itemList.map((entry) => ({ ...entry })),
      curMenuId: this._curMenuId,
      curItemId: this._curItemId,
    };
  }

  loadState(state) {
    this._list = state.list.map((entry) => ({ ...entry }));
    this._itemList = state.itemList.map((entry) => ({ ...entry }));
    this._curMenuId = state.curMenuId;
    this._curItemId = state.curItemId;
    this._menuSaveHandle = 0;
    this._barSaveHandle = 0;
    this._oldPort = null;
  }
}

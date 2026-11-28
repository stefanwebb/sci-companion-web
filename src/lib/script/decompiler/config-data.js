// Data the decompiler needs that SCICompanion reads from files next to the executable. GENERATED from
// vendor/scicompanion/Decompiler/{Decompiler.ini,game.sh} and vendor/scicompanion/CompileInclude/{sci.sh,keys.sh};
// kept as a module so that the decompiler works without any of those files being present.

/** The default Decompiler.ini (TOML): parameter names, enum categories, bitfield properties ... */
export const DEFAULT_DECOMPILER_INI = `[methodParameterNames]
changeState = "newState"
handleEvent = "pEvent"
dispatchEvent = "pEvent"
doVerb = "theVerb"
newRoom = "newRoomNumber"
setRegions = "scriptNumbers"
setFeatures = "theFeatures"
setLocales = "scriptNumbers"
setSpeed = "newSpeed"
setCursor = "cursorNumber"
setScript = [ "theScript", "sendParams"]
drawPic = [ "picNumber", "picAnimation" ]
overlay = [ "picNumber", "picAnimation" ]
setCycle = [ "theCycler", "sendParams" ]
setMotion = [ "theMover", "sendParams" ]
setAvoider = [ "theAvoider", "sendParams" ]
observeControl = "bits"
ignoreControl = "bits"
onControl = "fUsePoint"
distanceTo = "pObj"
setStep = [ "newX", "newY" ]
setDirection = "newDirection"
display = "theText"

[methodParameterNames.Cycle] # not yet implemented
init = "theClient"

[enums]
evType = [ "ev.*" ]
verbType = [ "WALK", "LOOK", "DO", "TALK", "ASK", "HELP" ]
drawPicAnimation = ["dp.*"]
drawPicClear = ["dpCLEAR", "dpNO_CLEAR"]
rsType = [ "rs.*" ]
fiType = [ "fi.*" ]
palType = [ "pal.*" ]
sndType = [ "snd.*" ]
grType = [ "gr.*" ]
pvType = [ "pv.*" ]
msgType = [ "msg.*" ]
evMsgType = [ "KEY_.*", "JOY_.*" ]
evModType = [ "em.*" ]
signalType = [ "notUpd" ,"fixPriOn" ,"isExtra" ,"noTurn" ,"skipCheck" ,"ignoreHorizon" , "ignAct" ]
memType = [ "mem.*" ]
 
[commonSwitchValueTypes]
theVerb = "verbType"
"pEvent.message" = "evMsgType"
"pEvent.type" = "evType"
"pEvent.modifiers" = "evModType"
pEventMessage = "evMsgType"
pEventType = "evType"
pEventModifiers = "evModType"
signal = "signalType"

# use certain enums when assigning to or comparing to parameters for a function
[methodParameterTypes]
doVerb = [ "verbType" ]
firstTrue = [ "selector" ]
allTrue = [ "selector" ]
respondsTo = [ "selector" ]
eachElementDo = [ "selector" ]

# use certain enums when passing parameters to kernel calls
[kernelParameterTypes]
DrawPic = [ "", "drawPicAnimation", "drawPicClear" ]
Load = [ "rsType" ]
FileIO = [ "fiType" ]
Palette = [ "palType" ]
PalVary = [ "pvType" ]
DoSound = [ "sndType" ]
Graph = [ "grType" ]
Message = [ "msgType" ]
Memory = [ "memType" ]

[bitfieldProperties]
bitfieldProperties = [ "style", "signal", "flags", "modifiers", "scaleSignal", "syncCue", "prevCue", "onMeCheck", "state", "type", "illegalBits" ]

[textResourceTuples]
textResourceTuples = [ "Print", "FormatPrint" ]`;

/** The game.sh stub that SCICompanion copies into a decompiled game's src folder. */
export const DEFAULT_GAME_SH = `/*************************************************************************
 * SCI Game Header
 *************************************************************************
 * Put all the defines specific to your game in here
 *************************************************************************/

// e.g.
// (define MAIN_SCRIPT			  0)
// (define MENU_ABOUT			$101)`;

/** Defines of sci.sh + keys.sh that are the same for SCI0 and SCI1.1 games. */
export const DEFINES_COMMON = Object.freeze({
  TRUE: 1, FALSE: 0, NULL: 0, rtTOP: 0, rtLEFT: 1, rtBOTTOM: 2, rtRIGHT: 3, clBLACK: 0, clNAVY: 1, clGREEN: 2,
  clTEAL: 3, clMAROON: 4, clPURPLE: 5, clBROWN: 6, clSILVER: 7, clGREY: 8, clBLUE: 9, clLIME: 10, clCYAN: 11,
  clRED: 12, clFUCHSIA: 13, clYELLOW: 14, clWHITE: 15, clTRANSPARENT: 65535, rsVIEW: 128, rsPIC: 129, rsSCRIPT: 130,
  rsTEXT: 131, rsSOUND: 132, rsMEMORY: 133, rsVOCAB: 134, rsFONT: 135, rsCURSOR: 136, rsPATCH: 137, VISUAL: 1,
  PRIORITY: 2, CONTROL: 4, VISUAL_PRIORITY: 3, VISUAL_CONTROL: 5, PRIORITY_CONTROL: 6, ALL_SCREENS: 7, ctlBLACK: 1,
  ctlNAVY: 2, ctlGREEN: 4, ctlTEAL: 8, ctlMAROON: 16, ctlPURPLE: 32, ctlBROWN: 64, ctlSILVER: 128, ctlGREY: 256,
  ctlBLUE: 512, ctlLIME: 1024, ctlCYAN: 2048, ctlRED: 4096, ctlFUCHSIA: 8192, ctlYELLOW: 16384, ctlWHITE: 32768,
  dpOPEN_INSTANTLY: 65535, dpOPEN_HCENTER: 0, dpOPEN_VCENTER: 1, dpOPEN_RIGHT: 2, dpOPEN_LEFT: 3, dpOPEN_BOTTOM: 4,
  dpOPEN_TOP: 5, dpOPEN_EDGECENTER: 6, dpOPEN_CENTEREDGE: 7, dpOPEN_CHECKBOARD: 8, dpCLEAR: 1, dpNO_CLEAR: 0,
  nwNORMAL: 0, nwTRANSPARENT: 1, nwNOFRAME: 2, nwTRANSPARENT_NOFRAME: 3, nwTITLE: 4, nwNODRAW: 8, nwON_TOP: 65535,
  dsCOORD: 100, dsALIGN: 101, dsCOLOR: 102, dsCOLOUR: 102, dsBACKGROUND: 103, dsDISABLED: 104, dsFONT: 105,
  dsWIDTH: 106, dsSAVEPIXELS: 107, dsRESTOREPIXELS: 108, alRIGHT: 65535, alLEFT: 0, alCENTER: 1, evNULL: 0,
  evMOUSEBUTTON: 1, evMOUSERELEASE: 2, evMOUSE: 3, evKEYBOARD: 4, evKEYUP: 8, evMENUSTART: 16, evMENUHIT: 32,
  evJOYSTICK: 64, evSAID: 128, evJOYDOWN: 256, evJOYUP: 512, evNOJOYSTICK: 32768, evMOUSEKEYBOARD: 5,
  evALL_EVENTS: 32767, evPEEK: 32768, emRIGHT_SHIFT: 1, emLEFT_SHIFT: 2, emSHIFT: 3, emCTRL: 4, emALT: 8,
  emSCR_LOCK: 16, emNUM_LOCK: 32, emCAPS_LOCK: 64, emINSERT: 128, emLEFT_BUTTON: 1, emRIGHT_BUTTON: 3, fCREATE: 2,
  ssSTOPPED: 0, ssINITIALIZED: 1, ssPAUSED: 3, ctlBUTTON: 1, ctlTEXT: 2, ctlEDIT: 3, ctlICON: 4, ctlSELECTOR: 6,
  gtTIME_ELAPSED: 0, gtTIME_OF_DAY: 1, miFREEHEAP: 0, miLARGESTPTR: 1, miLARGESTHUNK: 2, miFREEHUNK: 3, ssUPDOWN: 1,
  ssLEFTRIGHT: 2, ssFULL_SHAKE: 3, ocVISUAL: 1, ocPRIORITY: 2, ocSPECIAL: 4, CENTER: 0, UP: 1, UPRIGHT: 2, RIGHT: 3,
  DOWNRIGHT: 4, DOWN: 5, DOWNLEFT: 6, LEFT: 7, UPLEFT: 8, cdFORWARD: 1, cdNONE: 0, cdBACKWARD: 65535, EDGE_NONE: 0,
  EDGE_TOP: 1, EDGE_RIGHT: 2, EDGE_BOTTOM: 3, EDGE_LEFT: 4, DOOR_NULL: 0, DOOR_CUED: 1, DOOR_OPEN: 2, DOOR_CLOSED: 3,
  USE_POINT: 1, USE_RECT: 0, STRING_LESSTHAN: 65535, STRINGS_EQUAL: 0, STRING_GREATER: 1, diGET_DEVICE: 0,
  diGET_CURRENT_DEVICE: 1, diPATHS_EQUAL: 2, diIS_FLOPPY: 3, jsCALL_DRIVER: 12, grGET_COLOURS: 2, grDRAW_LINE: 4,
  grSAVE_BOX: 7, grRESTORE_BOX: 8, grFILL_BOX_BACKGROUND: 9, grFILL_BOX_FOREGROUND: 10, grFILL_BOX: 11,
  grUPDATE_BOX: 12, grREDRAW_BOX: 13, grADJUST_PRIORITY: 14, smMENU_NOSAID: 32, smMENU_SAID: 109, smMENU_TEXT: 110,
  smMENU_SHORTCUTKEY: 111, smMENU_ENABLE: 112, smMENU_113: 113, SET_CURSOR_VISIBLE: 1, notUpd: 1, fixPriOn: 16,
  isExtra: 512, noTurn: 2048, skipCheck: 4096, ignoreHorizon: 8192, ignAct: 16384, KEY_BACK: 8, KEY_TAB: 9,
  KEY_SHIFTTAB: 3840, KEY_CLEAR: 12, KEY_RETURN: 13, KEY_SHIFT: 16, KEY_CONTROL: 17, KEY_MENU: 18, KEY_PAUSE: 19,
  KEY_CAPITAL: 20, KEY_ESCAPE: 27, KEY_ESC: 27, KEY_SPACE: 32, KEY_PRIOR: 33, KEY_NEXT: 34, KEY_END: 20224,
  KEY_HOME: 18176, KEY_LEFT: 19200, KEY_UP: 18432, KEY_RIGHT: 19712, KEY_DOWN: 20480, KEY_PAGEDOWN: 18688,
  KEY_PAGEUP: 20736, KEY_PERCENT: 37, KEY_SELECT: 41, KEY_PRINT: 42, KEY_EXECUTE: 43, KEY_SNAPSHOT: 44,
  KEY_INSERT: 20992, KEY_DELETE: 21248, KEY_HELP: 47, KEY_0: 48, KEY_1: 49, KEY_2: 50, KEY_3: 51, KEY_4: 52,
  KEY_5: 53, KEY_6: 54, KEY_7: 55, KEY_8: 56, KEY_9: 57, KEY_QUESTION: 63, KEY_A: 65, KEY_B: 66, KEY_C: 67, KEY_D: 68,
  KEY_E: 69, KEY_F: 70, KEY_G: 71, KEY_H: 72, KEY_I: 73, KEY_J: 74, KEY_K: 75, KEY_L: 76, KEY_M: 77, KEY_N: 78,
  KEY_O: 79, KEY_P: 80, KEY_Q: 81, KEY_R: 82, KEY_S: 83, KEY_T: 84, KEY_U: 85, KEY_V: 86, KEY_W: 87, KEY_X: 88,
  KEY_Y: 89, KEY_Z: 90, KEY_a: 97, KEY_b: 98, KEY_c: 99, KEY_d: 100, KEY_e: 101, KEY_f: 102, KEY_g: 103, KEY_h: 104,
  KEY_i: 105, KEY_j: 106, KEY_k: 107, KEY_l: 108, KEY_m: 109, KEY_n: 110, KEY_o: 111, KEY_p: 112, KEY_q: 113,
  KEY_r: 114, KEY_s: 115, KEY_t: 116, KEY_u: 117, KEY_v: 118, KEY_w: 119, KEY_x: 120, KEY_y: 121, KEY_z: 122,
  KEY_ALT_q: 4096, KEY_ALT_w: 4352, KEY_ALT_e: 4608, KEY_ALT_r: 4864, KEY_ALT_t: 5120, KEY_ALT_y: 5376,
  KEY_ALT_u: 5632, KEY_ALT_i: 5888, KEY_ALT_o: 6144, KEY_ALT_p: 6400, KEY_ALT_a: 7680, KEY_ALT_s: 7936,
  KEY_ALT_d: 8192, KEY_ALT_f: 8448, KEY_ALT_g: 8704, KEY_ALT_h: 8960, KEY_ALT_j: 9216, KEY_ALT_k: 9472,
  KEY_ALT_l: 9728, KEY_ALT_z: 11264, KEY_ALT_x: 11520, KEY_ALT_c: 11776, KEY_ALT_v: 12032, KEY_ALT_b: 12288,
  KEY_ALT_n: 12544, KEY_ALT_m: 12800, KEY_NUMPAD0: 20992, KEY_NUMPAD1: 20224, KEY_NUMPAD2: 20480, KEY_NUMPAD3: 20736,
  KEY_NUMPAD4: 19200, KEY_NUMPAD5: 19456, KEY_NUMPAD6: 19712, KEY_NUMPAD7: 18176, KEY_NUMPAD8: 18432,
  KEY_NUMPAD9: 18688, KEY_MULTIPLY: 42, KEY_ADD: 43, KEY_SEPARATOR: 47, KEY_SUBTRACT: 45, KEY_DECIMAL: 46,
  KEY_DIVIDE: 47, KEY_F1: 15104, KEY_F2: 15360, KEY_F3: 15616, KEY_F4: 15872, KEY_F5: 16128, KEY_F6: 16384,
  KEY_F7: 16640, KEY_F8: 16896, KEY_F9: 17152, KEY_F10: 17408, JOY_NULL: 0, JOY_UP: 1, JOY_UPRIGHT: 2, JOY_RIGHT: 3,
  JOY_DOWNRIGHT: 4, JOY_DOWN: 5, JOY_DOWNLEFT: 6, JOY_LEFT: 7, JOY_UPLEFT: 8,
});

/** Defines that only exist (or differ) under #ifdef SCI_0. */
export const DEFINES_SCI0 = Object.freeze({
  ENABLED: 1, DISABLED: 0, dpCLOSEREOPEN_HCENTER: 9, dpCLOSEREOPEN_VCENTER: 10, dpCLOSEREOPEN_RIGHT: 11,
  dpCLOSEREOPEN_LEFT: 12, dpCLOSEREOPEN_BOTTOM: 13, dpCLOSEREOPEN_TOP: 14, dpCLOSEREOPEN_EDGECENTER: 15,
  dpCLOSEREOPEN_CENTEREDGE: 16, dpCLOSEREOPEN_CHECKBOARD: 17, fOPENFAIL: 0, fOPENCREATE: 1, sndINIT: 0, sndPLAY: 1,
  sndNOP: 2, sndDISPOSE: 3, sndSET_SOUND: 4, sndSTOP: 5, sndPAUSE: 6, sndRESUME: 7, sndVOLUME: 8, sndUPDATE: 9,
  sndFADE: 10, sndCHECK_DRIVER: 11, sndSTOP_ALL: 12,
});

/** Defines that only exist (or differ) under #ifdef SCI_1_1. */
export const DEFINES_SCI11 = Object.freeze({
  rsBITMAP: 138, rsPALETTE: 139, rsCDAUDIO: 140, rsAUDIO: 141, rsSYNC: 142, rsMESSAGE: 143, rsAUDIOMAP: 144,
  rsHEAP: 145, rsAUDIO36: 146, rsSYNC36: 147, dpOPEN_PIXELATION: 9, dpOPEN_FADEPALETTE: 10, dpOPEN_SCROLL_RIGHT: 11,
  dpOPEN_SCROLL_LEFT: 12, dpOPEN_SCROLL_UP: 13, dpOPEN_SCROLL_DOWN: 14, dpOPEN_NO_TRANSITION: 100,
  dpANIMATION_BLACKOUT: 32768, fOPENFAIL: 1, fOPENCREATE: 0, evVERB: 16384, evMOVE: 4096, evHELP: 8192,
  evHELPVERB: 24576, sndMASTER_VOLUME: 0, sndSET_SOUND: 1, sndRESTORE: 2, sndGET_POLYPHONY: 3,
  sndGET_AUDIO_CAPABILITY: 4, sndSUSPEND: 5, sndINIT: 6, sndDISPOSE: 7, sndPLAY: 8, sndSTOP: 9, sndPAUSE: 10,
  sndFADE: 11, sndSET_HOLD: 12, sndDUMMY: 13, sndSET_VOLUME: 14, sndSET_PRIORITY: 15, sndSET_LOOP: 16,
  sndUPDATE_CUES: 17, sndSEND_MIDI: 18, sndGLOBAL_REVERB: 19, sndUPDATE: 20, audWPLAY: 1, audPLAY: 2, audSTOP: 3,
  audPAUSE: 4, audRESUME: 5, audPOSITION: 6, audRATE: 7, audVOLUME: 8, audLANGUAGE: 9, audCD: 10, syncSTART: 0,
  syncNEXT: 1, syncSTOP: 2, fiOPEN: 0, fiCLOSE: 1, fiREAD: 2, fiWRITE: 3, fiUNLINK: 4, fiREAD_STRING: 5,
  fiWRITE_STRING: 6, fiSEEK: 7, fiFIND_FIRST: 8, fiFIND_NEXT: 9, fiEXISTS: 10, fiRENAME: 11, palSET_FROM_RESOURCE: 1,
  palSET_FLAG: 2, palUNSET_FLAG: 3, palSET_INTENSITY: 4, palFIND_COLOR: 5, palANIMATE: 6, palSAVE: 7, palRESTORE: 8,
  pvINIT: 0, pvREVERSE: 1, pvGET_CURRENT_STEP: 2, pvUNINIT: 3, pvCHANGE_TARGET: 4, pvCHANGE_TICKS: 5,
  pvPAUSE_RESUME: 6, msgGET: 0, msgNEXT: 1, msgSIZE: 2, msgREF_NOUN: 3, msgREF_VERB: 4, msgREF_COND: 5, msgPUSH: 6,
  msgPOP: 7, msgLAST_MESSAGE: 8, memALLOC_CRIT: 1, memALLOC_NONCRIT: 2, memFREE: 3, memCOPY: 4, memPEEK: 5,
  memPOKE: 6, PTotalAccess: 0, PNearestAccess: 1, PBarredAccess: 2, PContainedAccess: 3, omcDISABLE: 26505,
  omcCOLORS: 1, omcPOLYGON: 2, icDISABLED: 4, icVISIBLE: 32, csENABLED: 1, csEXIT: 2, csFILTER: 4, csSELECTED: 8,
  ssScalable: 1, ssAutoScale: 2, ssNotStepScale: 4,
});

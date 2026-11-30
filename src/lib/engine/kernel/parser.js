// Kernel functions of the text parser: Parse, Said, SetSynonyms.
// Ports ScummVM's engines/sci/engine/kparse.cpp.
//
// `s.vocabulary` exists only for games with a parser vocabulary. ScummVM has no check for that in kParse and
// kSaid (its Vocabulary pointer is null and the call crashes); here they answer "nothing parsed" /
// "no match" instead.

import { said } from '../parser/said.js';
import { SAID_NO_MATCH, SAID_PARTIAL_MATCH, hasParser } from '../parser/vocabulary.js';

export const parserKernels = {
  /**
   * Said(spec): matches the sentence of the last Parse() against a said spec.
   * Returns 1 on a match (and claims the parsed event unless the spec ends with '>'), 0 otherwise.
   */
  Said(s, args) {
    const heap_said_block = args[0];
    const voc = s.vocabulary;

    // ScummVM: a value without a segment is not a pointer. Here only the null pointer can be told apart.
    if (!heap_said_block) return 0;

    if (!voc) return 0;

    if (!voc.parser_event || s.readSelector(voc.parser_event, s.sel.claimed)) {
      return 0;
    }

    const new_lastmatch = said(voc, s.heap.bytes, false, heap_said_block);
    if (new_lastmatch !== SAID_NO_MATCH) { /* Build and possibly display a parse tree */
      if (new_lastmatch !== SAID_PARTIAL_MATCH) s.writeSelector(voc.parser_event, s.sel.claimed, 1);

      return 1;
    }
    return 0;
  },

  /**
   * Parse(string, event): tokenizes and parses what the player typed. On success the parse tree is kept for
   * Said() and the event is left unclaimed; returns 1. A word that is not in the vocabulary, or a sentence the
   * grammar does not know, claims the event and calls the game's wordFail / syntaxFail method.
   */
  *Parse(s, args) {
    const stringpos = args[0];
    const string = s.heap.getString(stringpos);
    const event = args[1];
    const voc = s.vocabulary;
    if (!voc) return 0;

    voc.checkVocabularySwitch();
    voc.parser_event = event;
    const params = [s.parserStringAddr, stringpos];

    // The accumulator as kParse leaves it (s->r_acc).
    let acc;

    const { result: res, words, error } = voc.tokenizeString(string);
    voc.parserIsValid = false; /* not valid */

    if (res && words.length) {
      voc.synonymizeTokens(words);

      acc = 1;

      voc.replacePronouns(words);

      const syntax_fail = voc.parseGNF(words);

      if (syntax_fail) {
        acc = 1;
        s.writeSelector(event, s.sel.claimed, 1);

        /* Issue warning */
        // The method runs in the same VM: what it leaves in the accumulator is what Parse() returns.
        const result = yield s.invoke(s.gameObject, s.sel.syntaxFail, params);
        if (typeof result === 'number') acc = result;
      } else {
        voc.parserIsValid = true;
        voc.storePronounReference();
        s.writeSelector(event, s.sel.claimed, 0);
      }
    } else {
      acc = 0;
      s.writeSelector(event, s.sel.claimed, 1);

      if (error) {
        s.heap.setString(s.parserStringAddr, error);
        /* Issue warning: */

        yield s.invoke(s.gameObject, s.sel.wordFail, params);
        return 1; /* Tell them that it didn't work */
      }
    }

    return acc;
  },

  /**
   * SetSynonyms(collection): makes the synonyms of the scripts of a list of objects (the current room and its
   * regions) the active ones.
   */
  SetSynonyms(s, args) {
    const object = args[0];
    const voc = s.vocabulary;

    // Only SCI0-SCI1 EGA games had a parser. In newer versions, this is a stub
    if (!hasParser(s) || !voc) return undefined;

    voc.clearSynonyms();

    const list = s.readSelector(object, s.sel.elements);

    for (const objpos of s.lists.values(list)) {
      const script = s.readSelector(objpos, s.sel.number);

      // ScummVM looks at the script only when it is loaded (getScriptSegment() without loading it);
      // s.getScriptSynonyms() answers null for a script that is not in memory or has no synonyms block.
      const synonyms = s.getScriptSynonyms(script);
      const numSynonyms = synonyms ? synonyms.length >> 2 : 0;

      for (let i = 0; i < numSynonyms; i++) {
        voc.addSynonym({
          replaceant: synonyms[i * 4] | (synonyms[i * 4 + 1] << 8),
          replacement: synonyms[i * 4 + 2] | (synonyms[i * 4 + 3] << 8),
        });
      }
    }

    return undefined;
  },
};

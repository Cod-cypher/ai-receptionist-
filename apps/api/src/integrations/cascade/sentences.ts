/**
 * Cuts a reply streamed as text into sentences, as they are finished: each
 * is checked and handed to the voice before the next is written, so the
 * caller hears the first while the model is still writing the rest.
 */

/** A clause this long, ended with a comma, may be said before its sentence ends: the first audio comes sooner. */
const CLAUSE_WORDS = 8;
/**
 * A clause that opens a question is never said before its sentence ends: a question is checked whole, and one that
 * fails its check is not said at all. Real call df64611e: "What do you need help with right now," went out alone, the
 * rest was refused, and the caller heard half a question as the call closed.
 */
const OPENS_A_QUESTION = /^(?:so,?\s+|and\s+|okay,?\s+|alright,?\s+)?(?:what|what's|where|where's|when|who|who's|how|how's|which|why|do|does|did|is|are|was|were|can|could|would|will|should|may|have|has|any)\b/i;

/** A question begins here, after a dash or a comma ("…the pickup details—where are you right now?"). */
const ASKS = /^(?:(?:and|but|so|now|then|okay|ok|alright)[,\s]+)*(?:what|what's|where|where's|when|who|who's|how|how's|which|why|do|does|did|is|are|was|were|can|could|would|will|should|may|have|has|any)\b/i;

/**
 * A sentence with the question on its end taken off: "Doing well, thanks, how can I help today?" is "Doing well,
 * thanks." Null when the whole of it is the question. Real calls f26a19dd, 6ab9104e, 80263d67 and e29a3bb9: each time
 * the answer was thrown away with the question after it, and the caller heard "Okay."
 */
export function withoutQuestion(sentence: string): string | null {
  if (!sentence.includes('?')) return null;
  if (ASKS.test(sentence.trim())) return null;
  for (const gap of sentence.matchAll(/\s*(?:[—–;:,]|\s-\s|\.{3}|…)\s*/g)) {
    if (!ASKS.test(sentence.slice(gap.index + gap[0].length))) continue;
    const head = sentence.slice(0, gap.index).replace(/(?:[,;\s]+(?:and|but|so))+$/i, '').trim();
    if (head.includes('?')) return null;
    if (head.split(/\s+/).length < 2 && !/^(?:yes|yeah|no|sure)$/i.test(head)) return null;
    return /[.!]$/.test(head) ? head : `${head}.`;
  }
  return null;
}

export class SentenceCutter {
  private buffer = '';

  /** More text: the sentences it finishes, in order. `first`: nothing has been cut yet, so a long first clause may go alone. */
  push(text: string, first = false): string[] {
    this.buffer += text;
    const out: string[] = [];
    // Each end of a sentence in turn: a stop, ! or ?, with any closing quote or bracket, then a space. The search
    // goes on from past an end that is not one ("St. Louis"), never back to the start: searching again from the
    // start found the same false end for ever, and a reply with "Highway 10. A driver…" in it stopped the whole
    // process (cascade fuzz seed 229, 4 December 2026). A number before a stop ends a sentence like any word;
    // "3.5" is never cut, as no space follows its stop.
    const end = /[.!?]["')\]]*\s+/g;
    let cut = 0;
    for (let match = end.exec(this.buffer); match; match = end.exec(this.buffer)) {
      const stop = match.index + match[0].trimEnd().length;
      const sentence = this.buffer.slice(cut, stop).trim();
      // "St. Louis", "Mr. Smith": not the end of a sentence; look on from here.
      if (/\b(?:St|Mr|Mrs|Ms|Dr|No|approx)\.$/i.test(sentence)) continue;
      if (sentence) out.push(sentence);
      cut = match.index + match[0].length;
    }
    this.buffer = this.buffer.slice(cut);
    if (first && out.length === 0) {
      const comma = /^(.*?,)(\s+)/s.exec(this.buffer);
      if (comma && comma[1]!.trim().split(/\s+/).length >= CLAUSE_WORDS && !OPENS_A_QUESTION.test(comma[1]!.trim())) {
        out.push(comma[1]!.trim());
        this.buffer = this.buffer.slice(comma[0].length);
      }
    }
    return out;
  }

  /** The stream is over: what is left, if anything. */
  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest || null;
  }
}

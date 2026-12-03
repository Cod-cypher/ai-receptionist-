/**
 * Cuts a reply streamed as text into sentences, as they are finished: each
 * is checked and handed to the voice before the next is written, so the
 * caller hears the first while the model is still writing the rest.
 */

/** A clause this long, ended with a comma, may be said before its sentence ends: the first audio comes sooner. */
const CLAUSE_WORDS = 8;

export class SentenceCutter {
  private buffer = '';

  /** More text: the sentences it finishes, in order. `first`: nothing has been cut yet, so a long first clause may go alone. */
  push(text: string, first = false): string[] {
    this.buffer += text;
    const out: string[] = [];
    for (;;) {
      const match = /^(.*?[.!?]["')\]]*)(\s+)/s.exec(this.buffer);
      if (!match) break;
      const sentence = match[1]!.trim();
      this.buffer = this.buffer.slice(match[0].length);
      // "St. Louis", "Mr. Smith", "3.5": not the end of a sentence.
      if (/\b(?:St|Mr|Mrs|Ms|Dr|No|approx)\.$/i.test(sentence) || /\d\.$/.test(sentence)) {
        this.buffer = `${sentence} ${this.buffer}`;
        if (!/[.!?]["')\]]*\s/.test(this.buffer.slice(sentence.length + 1))) break;
        continue;
      }
      if (sentence) out.push(sentence);
    }
    if (first && out.length === 0) {
      const comma = /^(.*?,)(\s+)/s.exec(this.buffer);
      if (comma && comma[1]!.trim().split(/\s+/).length >= CLAUSE_WORDS) {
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

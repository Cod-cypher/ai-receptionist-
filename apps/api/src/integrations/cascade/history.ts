/**
 * The conversation as the cascade pipeline's text model is given it, kept by
 * the gateway. The caller's entries are their words, turn by turn. The
 * receptionist's are only what the caller heard of each reply: a reply cut
 * off is kept as far as it played, and one dropped before any of it played
 * never enters. The state of the call is not kept here: it is a note on the
 * last message only, replaced each turn (`messagesFor`).
 */

import type { ChatMessage } from './text-model';

/** Entries kept: the oldest go first, past this many. Twenty turns each way is longer than most calls. */
const KEPT = 40;

interface Entry {
  role: 'user' | 'assistant';
  /** For a reply: filled in once it has finished playing, or been stopped. Null while it plays. */
  content: string | null;
  /** The reply it is, for `heard`. */
  replyId?: string;
}

export class CascadeHistory {
  private readonly entries: Entry[] = [];

  /** The caller's words on a turn. An empty turn (nothing made out) is kept as such, so the model sees it was there. */
  caller(words: string): void {
    const content = words.trim() || '(nothing could be made out)';
    // Words that carry on from the caller's last entry (read again from an earlier turn whose reply they never heard): that entry, grown.
    const last = this.entries.at(-1);
    if (last?.role === 'user' && last.content && content.startsWith(last.content) && last.content !== '(nothing could be made out)') {
      last.content = content;
      return;
    }
    this.entries.push({ role: 'user', content });
    this.trim();
  }

  /** A reply has begun: its place is kept, after the turn it answers, until the caller has heard what they will of it. */
  replyBegun(replyId: string): void {
    this.entries.push({ role: 'assistant', content: null, replyId });
    this.trim();
  }

  /** What the caller heard of a reply. Nothing heard: the reply leaves the history, as if never said. */
  heard(replyId: string, text: string): void {
    const at = this.entries.findIndex((entry) => entry.replyId === replyId);
    if (at < 0) return;
    if (text.trim()) this.entries[at] = { role: 'assistant', content: text.trim(), replyId };
    else this.entries.splice(at, 1);
  }

  /**
   * The messages for a request: the conversation as it stands, with the
   * last caller turn's words replaced by `note`, which holds them. Replies
   * still playing are left out; entries of one role in a row are joined, as
   * the providers want them to alternate.
   */
  messagesFor(note: string): ChatMessage[] {
    const settled = this.entries.filter((entry) => entry.content !== null) as Array<Entry & { content: string }>;
    let lastUser = -1;
    for (let i = settled.length - 1; i >= 0; i -= 1) {
      if (settled[i]!.role === 'user') {
        lastUser = i;
        break;
      }
    }
    const messages: ChatMessage[] = [];
    settled.forEach((entry, i) => {
      // The last turn's words are in the note; whatever came after it (a reply still being heard) is left out.
      if (lastUser >= 0 && i >= lastUser) return;
      const last = messages.at(-1);
      if (last && last.role === entry.role) last.content = `${last.content}\n${entry.content}`;
      else messages.push({ role: entry.role, content: entry.content });
    });
    const last = messages.at(-1);
    if (last && last.role === 'user') last.content = `${last.content}\n\n${note}`;
    else messages.push({ role: 'user', content: note });
    // The providers want the first message to be the caller's.
    if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: '(the call has begun)' });
    return messages;
  }

  /**
   * The messages a request would be given once the caller's words on this turn are `words`, without keeping
   * them: for a reply begun at the turn's end, before the words are settled (brief B). Kept or not, the history
   * is as it was.
   */
  messagesIfCaller(words: string, note: string): ChatMessage[] {
    const copy = new CascadeHistory();
    copy.entries.push(...this.entries.map((entry) => ({ ...entry })));
    copy.caller(words);
    return copy.messagesFor(note);
  }

  private trim(): void {
    while (this.entries.length > KEPT) this.entries.shift();
  }
}

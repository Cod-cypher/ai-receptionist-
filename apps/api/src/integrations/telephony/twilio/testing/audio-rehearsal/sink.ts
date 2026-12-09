/**
 * Where the audio rehearsal keeps a run: the journal as the gateway wrote it, with both sides' audio, under the names
 * a real call's files have (`<call>.jsonl`, `<call>.wav`, `<call>-receptionist.wav`), so the tools that read a real
 * call read a rehearsal (`npm run call:audio -- <file>`).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mulawToWav } from '../../../../audio/g711';
import { serializeJournal, type CallJournal, type JournalSink } from '../../../../realtime/journal/call-journal';

export class RehearsalSink implements JournalSink {
  readonly keepsAudio = true;
  last: CallJournal | undefined;

  constructor(
    private readonly dir: string | null,
    private readonly name: string,
  ) {}

  write(journal: CallJournal, callerAudio?: Buffer, receptionistAudio?: Buffer): void {
    this.last = journal;
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, `${this.name}.jsonl`), serializeJournal(journal));
    if (callerAudio?.length) writeFileSync(join(this.dir, `${this.name}.wav`), mulawToWav(callerAudio));
    if (receptionistAudio?.length) writeFileSync(join(this.dir, `${this.name}-receptionist.wav`), mulawToWav(receptionistAudio));
  }
}

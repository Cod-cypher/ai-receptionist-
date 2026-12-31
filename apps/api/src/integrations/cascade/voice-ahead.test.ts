import { describe, expect, it } from 'vitest';

import { BegunEarly } from './early-request';
import type { TextModelEvent } from './text-model';
import type { VoiceCallbacks, VoiceSession } from './voice';
import { VoiceAheadSession, firstSentenceOf } from './voice-ahead';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A voice session that writes down what it is asked and says what it is told to, and a gateway that writes down what it hears. */
function setUp() {
  const log: string[] = [];
  let voice!: VoiceCallbacks;
  const inner: VoiceSession = {
    characters: 7,
    speak: (id, text) => void log.push(`inner.speak ${id} ${text}`),
    end: (id) => void log.push(`inner.end ${id}`),
    cancel: (id) => void log.push(`inner.cancel ${id}`),
    close: () => void log.push('inner.close'),
  };
  const callbacks: VoiceCallbacks = {
    onAudio: (id, audio) => void log.push(`audio ${id} ${audio.length}`),
    onDone: (id) => void log.push(`done ${id}`),
    onError: (id, error) => void log.push(`error ${id} ${error.message}`),
  };
  const session = new VoiceAheadSession((mine) => ((voice = mine), inner), callbacks);
  return { log, session, voice, heard: () => log.filter((line) => !line.startsWith('inner.')) };
}

async function* text(...pieces: string[]): AsyncIterable<TextModelEvent> {
  for (const piece of pieces) yield { type: 'text', text: piece } as TextModelEvent;
}

describe('the first sentence of a reply as it is written', () => {
  it('is the first whole sentence, as soon as the next has begun', async () => {
    expect(await firstSentenceOf(text('It depends on ', 'the distance. The team ', 'will say.'))).toBe('It depends on the distance.');
  });

  it('is all there was, when the reply ends without another', async () => {
    expect(await firstSentenceOf(text('We are open ', 'all night.'))).toBe('We are open all night.');
    expect(await firstSentenceOf(text())).toBeNull();
  });
});

describe('a request begun early, played to more than one reader', () => {
  it('wakes every reader for each event', async () => {
    let push!: (event: TextModelEvent | null) => void;
    async function* source(): AsyncIterable<TextModelEvent> {
      for (;;) {
        const event = await new Promise<TextModelEvent | null>((resolve) => (push = resolve));
        if (!event) return;
        yield event;
      }
    }
    const begun = new BegunEarly(() => source(), () => undefined);
    const read = async () => {
      let all = '';
      for await (const event of begun.replay()) if (event.type === 'text') all += event.text;
      return all;
    };
    const both = Promise.all([read(), read()]);
    await tick();
    push({ type: 'text', text: 'One. ' } as TextModelEvent);
    await tick();
    push({ type: 'text', text: 'Two.' } as TextModelEvent);
    await tick();
    push(null);
    expect(await both).toEqual(['One. Two.', 'One. Two.']);
  });
});

describe("audio made ahead, through the call's voice session", () => {
  it('asks the voice at once, and hands nothing on while the sentence is not approved', () => {
    const { log, session, voice } = setUp();
    session.prepare('We are open all night.');
    voice.onAudio('ahead1', Buffer.alloc(800));
    voice.onDone('ahead1');
    expect(log).toEqual(['inner.speak ahead1 We are open all night.', 'inner.end ahead1']);
  });

  it('hands on what was held as the reply\'s audio, and says it is done, with the session asked nothing more', async () => {
    const { session, voice, heard } = setUp();
    const prepared = session.prepare('We are open all night.');
    voice.onAudio('ahead1', Buffer.alloc(800));
    voice.onAudio('ahead1', Buffer.alloc(400));
    voice.onDone('ahead1');
    expect(session.speakPrepared('r3', prepared)).toBe(true);
    session.end('r3');
    expect(heard()).toEqual([]);
    await tick();
    expect(heard()).toEqual(['audio r3 800', 'audio r3 400', 'done r3']);
  });

  it('goes on handing on what the voice is still making of it', async () => {
    const { session, voice, heard } = setUp();
    const prepared = session.prepare('We are open all night.');
    voice.onAudio('ahead1', Buffer.alloc(800));
    session.speakPrepared('r3', prepared);
    session.end('r3');
    await tick();
    voice.onAudio('ahead1', Buffer.alloc(400));
    expect(heard()).toEqual(['audio r3 800', 'audio r3 400']);
    voice.onDone('ahead1');
    expect(heard()).toEqual(['audio r3 800', 'audio r3 400', 'done r3']);
  });

  it('keeps the words said after it behind it, and is done when both are', async () => {
    const { log, session, voice, heard } = setUp();
    const prepared = session.prepare('We are open all night.');
    session.speakPrepared('r3', prepared);
    session.speak('r3', 'Where are you?');
    session.end('r3');
    await tick();
    expect(log.slice(2)).toEqual(['inner.speak r3 Where are you?', 'inner.end r3']);
    // The later words' audio comes first: it waits.
    voice.onAudio('r3', Buffer.alloc(300));
    voice.onDone('r3');
    expect(heard()).toEqual([]);
    voice.onAudio('ahead1', Buffer.alloc(800));
    voice.onDone('ahead1');
    expect(heard()).toEqual(['audio r3 800', 'audio r3 300', 'done r3']);
  });

  it('cancels what was asked ahead and not wanted, and nothing of it is heard', () => {
    const { log, session, voice } = setUp();
    const prepared = session.prepare('We are open all night.');
    session.discard(prepared);
    voice.onAudio('ahead1', Buffer.alloc(800));
    voice.onDone('ahead1');
    expect(log).toEqual(['inner.speak ahead1 We are open all night.', 'inner.end ahead1', 'inner.cancel ahead1']);
    expect(session.speakPrepared('r3', prepared)).toBe(false);
  });

  it('has nothing to give when the voice failed it: the reply is spoken as any other', () => {
    const { session, voice, heard } = setUp();
    const prepared = session.prepare('We are open all night.');
    voice.onError('ahead1', new Error('no'));
    expect(session.speakPrepared('r3', prepared)).toBe(false);
    expect(heard()).toEqual([]);
  });

  it('says the reply\'s voice failed when it fails after it was taken', async () => {
    const { session, voice, heard } = setUp();
    session.speakPrepared('r3', session.prepare('We are open all night.'));
    await tick();
    voice.onError('ahead1', new Error('no'));
    expect(heard()).toEqual(['error r3 no']);
  });

  it('stops a reply taken from it when the reply is cancelled, and says it is done', async () => {
    const { log, session, voice, heard } = setUp();
    session.speakPrepared('r3', session.prepare('We are open all night.'));
    await tick();
    session.cancel('r3');
    voice.onAudio('ahead1', Buffer.alloc(800));
    voice.onDone('ahead1');
    await tick();
    expect(log).toContain('inner.cancel ahead1');
    expect(heard()).toEqual(['done r3']);
  });

  it('leaves every other reply to the session as it was', () => {
    const { log, session, voice } = setUp();
    session.speak('r1', 'Hello.');
    session.end('r1');
    session.cancel('r2');
    voice.onAudio('r1', Buffer.alloc(160));
    voice.onDone('r1');
    expect(log).toEqual(['inner.speak r1 Hello.', 'inner.end r1', 'inner.cancel r2', 'audio r1 160', 'done r1']);
    expect(session.characters).toBe(7);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SttProvider, SttSession, SttSessionCallbacks } from '../stt/stt-provider.interface';
import { LiveWords, backlogStart, createLiveWordsProvider } from './live-words';

/** A transcriber the test speaks for: it reports whatever the test says it heard. */
function fakeTranscriber(options: { fail?: string } = {}) {
  let callbacks!: SttSessionCallbacks;
  const session: SttSession & { written: Buffer[]; closed: boolean } = {
    written: [],
    closed: false,
    write(chunk) {
      this.written.push(chunk);
    },
    finish: async () => undefined,
    close() {
      this.closed = true;
    },
  };
  const provider: SttProvider = {
    name: 'fake',
    open: vi.fn(async (opened) => {
      callbacks = opened.callbacks;
      if (options.fail) throw new Error(options.fail);
      return session;
    }),
  };
  return { provider, session, hears: () => callbacks };
}

const opened = () => new Promise((resolve) => setImmediate(resolve));
const FRAME = Buffer.alloc(160, 0xff);

describe('the audio kept while the connection opens', () => {
  /** A transcriber whose session says when its socket opens: nothing is written to it before. */
  function opensLater() {
    const fake = fakeTranscriber();
    (fake.session as { reportsOpen?: boolean }).reportsOpen = true;
    return fake;
  }
  const FRAME_MS = 20;
  const feed = (live: LiveWords, fromMs: number, toMs: number) => {
    for (let at = fromMs; at < toMs; at += FRAME_MS) live.write(FRAME, at);
  };

  it('sends nothing until the socket opens, then the frames from the start chosen, and every frame after', async () => {
    const { provider, session, hears } = opensLater();
    const live = new LiveWords(provider, { label: 'call-1', onWords: () => undefined });
    await opened();
    feed(live, 0, 3_000);
    expect(session.written).toHaveLength(0);
    expect(live.queuedSpan()).toEqual({ fromMs: 0, toMs: 3_000 });
    hears().onOpen?.({ openedAt: Date.now(), keepFromMs: 2_500 });
    expect(session.written).toHaveLength(25);
    feed(live, 3_000, 3_100);
    expect(session.written).toHaveLength(30);
    // Its count of audio begins at the first frame sent: a result at 0-400 ms of it lies at 2.5-2.9 s of the call.
    hears().onSettledSegment?.('Hello.', { startMs: 0, endMs: 400, isFinal: true });
    expect(live.latestPlaced()).toEqual(expect.objectContaining({ fromMs: 2_500, toMs: 2_900, text: 'Hello.' }));
  });

  it('sends all it kept when no start is chosen, and at once for a session that does not say when it opens', async () => {
    const later = opensLater();
    const one = new LiveWords(later.provider, { label: 'call-1', onWords: () => undefined });
    await opened();
    feed(one, 0, 1_000);
    later.hears().onOpen?.({ openedAt: Date.now() });
    expect(later.session.written).toHaveLength(50);

    const now = fakeTranscriber();
    const two = new LiveWords(now.provider, { label: 'call-2', onWords: () => undefined });
    feed(two, 0, 1_000);
    await opened();
    expect(now.session.written).toHaveLength(50);
  });

  it('keeps the last 5 s while it waits, and counts from the first frame it sends', async () => {
    const { provider, session, hears } = opensLater();
    const live = new LiveWords(provider, { label: 'call-1', onWords: () => undefined });
    await opened();
    feed(live, 0, 8_000);
    expect(live.queuedSpan()).toEqual({ fromMs: 3_000, toMs: 8_000 });
    hears().onOpen?.({ openedAt: Date.now() });
    expect(session.written).toHaveLength(250);
    hears().onSettledSegment?.('Hi.', { startMs: 0, endMs: 300, isFinal: true });
    expect(live.latestPlaced()).toEqual(expect.objectContaining({ fromMs: 3_000, toMs: 3_300 }));
  });
});

describe('from where the audio kept while the connection opened is sent (backlogStart)', () => {
  const span = { fromMs: 0, toMs: 2_400 };
  it('is 300 ms before the first speech Silero heard in it', () => {
    // Windows of 32 ms: speech in the window ending at 1,632 began at 1,600.
    expect(backlogStart(span, [1_632, 1_664, 1_696], 32)).toBe(1_300);
  });
  it('is the last 0.5 s when Silero heard no speech in it', () => {
    expect(backlogStart(span, [], 32)).toBe(1_900);
    // Speech before the audio kept is none of it.
    expect(backlogStart({ fromMs: 3_000, toMs: 5_000 }, [1_000], 32)).toBe(4_500);
  });
  it('never sends less than the last 0.5 s, nor from before the first frame kept', () => {
    expect(backlogStart(span, [2_368], 32)).toBe(1_900);
    expect(backlogStart(span, [64], 32)).toBe(0);
    expect(backlogStart({ fromMs: 0, toMs: 300 }, [], 32)).toBe(0);
  });
});

describe('the caller\'s words, as they are said', () => {
  afterEach(() => vi.restoreAllMocks());

  it('has the settled parts of a sentence and the part still being said', async () => {
    const stt = fakeTranscriber();
    const onWords = vi.fn();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords });
    await opened();

    stt.hears().onInterimTranscript?.("I'm on");
    expect(live.words(0)).toBe("I'm on");
    stt.hears().onSettledSegment?.("I'm on I-95,");
    stt.hears().onInterimTranscript?.('near exit');
    stt.hears().onInterimTranscript?.('near exit 42.');

    expect(live.words(0)).toBe("I'm on I-95, near exit 42.");
    expect(onWords).toHaveBeenCalledTimes(4);
  });

  it('does not count an utterance twice when the transcriber reports its parts and then the whole', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    // Deepgram: each settled segment, then the last one again as the end of the utterance.
    stt.hears().onSettledSegment?.('A Honda');
    stt.hears().onSettledSegment?.('Civic.');
    stt.hears().onFinalTranscript('Civic.');

    expect(live.words(0)).toBe('A Honda Civic.');
  });

  it('takes whole utterances from a transcriber that reports nothing else', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    stt.hears().onFinalTranscript('A Honda Civic.');
    expect(live.words(0)).toBe('A Honda Civic.');
  });

  it('leaves out what was said before the turn began, and starts from nothing once its words are used', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    // A noise the turn detector never made a turn of.
    stt.hears().onSettledSegment?.('Mm.');
    now = 20_000;
    stt.hears().onSettledSegment?.('Exit 12.');

    expect(live.words(15_000)).toBe('Exit 12.');
    live.clear();
    expect(live.words(0)).toBe('');
  });

  it('keeps for the line of a turn what was heard since it began, whatever the reply took and let go', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    // Said before the turn began: not its line.
    stt.hears().onSettledSegment?.("It's not moving.");
    // As on a real call (be577e89): a part settled mid-turn, then the rest still being said as the turn ended.
    now = 20_000;
    stt.hears().onSettledSegment?.('No. I also');
    now = 22_000;
    stt.hears().onInterimTranscript?.("said I'm, like, ninety first");
    // The turn ends: the reply takes the words, and they are let go.
    expect(live.words(19_000)).toBe("No. I also said I'm, like, ninety first");
    live.clear();
    // As the session's own transcript comes, the transcriber has caught up with the end of the turn.
    now = 22_500;
    stt.hears().onInterimTranscript?.("said I'm, like, 91st South Street.");
    expect(live.heardSince(19_000)).toBe("No. I also said I'm, like, 91st South Street.");
    expect(live.words(19_000)).toBe("said I'm, like, 91st South Street.");

    // Settled, it is the same; a later turn begun after it has none of it.
    now = 23_000;
    stt.hears().onSettledSegment?.("said I'm, like, 91st South Street.");
    expect(live.heardSince(19_000)).toBe("No. I also said I'm, like, 91st South Street.");
    expect(live.heardSince(23_500)).toBe('');
  });

  it('gives a later turn a segment the turn detector cut in two, and not one that only settled late', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    // be577e89: "I am in the 91st", a turn's end, then "Michael Avenue" on the next turn, in one segment.
    stt.hears().onInterimTranscript?.('I am I am in the ninety first');
    const secondTurn = 12_000;
    now = 12_500;
    stt.hears().onInterimTranscript?.('I am I am in the ninety first Michael');
    now = 13_500;
    stt.hears().onSettledSegment?.('I am I am in the 91st Michael Avenue.');
    expect(live.heardSince(secondTurn)).toBe('I am I am in the 91st Michael Avenue.');

    // "It's a Honda", said and made out before the name turn began, settled only once it had.
    now = 20_000;
    stt.hears().onInterimTranscript?.("It's a Honda");
    const nameTurn = 21_000;
    now = 21_200;
    // Running text sent again, unchanged: no word of it was said on the name turn.
    stt.hears().onInterimTranscript?.("It's a Honda");
    now = 21_800;
    stt.hears().onSettledSegment?.("It's a Honda Civic.");
    expect(live.heardSince(nameTurn)).toBe('');
    // What they said on the name turn is its line.
    now = 22_000;
    stt.hears().onInterimTranscript?.('Michael.');
    expect(live.heardSince(nameTurn)).toBe('Michael.');
    // A turn before it, transcribed only now, has none of it.
    expect(live.heardSince(20_500, nameTurn)).toBe('');
  });

  it('has nothing for the line of a turn once the transcriber has failed', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();
    stt.hears().onSettledSegment?.('Exit 12.');
    expect(live.heardSince(0)).toBe('Exit 12.');
    stt.hears().onError(new Error('socket hang up'));
    expect(live.heardSince(0)).toBe('');
  });

  it('passes the caller\'s audio on, the frames from before the connection opened included', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    live.write(FRAME);
    live.write(FRAME);
    expect(stt.session.written).toHaveLength(0);
    await opened();
    live.write(FRAME);

    expect(stt.session.written).toHaveLength(3);
    expect(stt.provider.open).toHaveBeenCalledWith(expect.objectContaining({ encoding: 'mulaw', sampleRate: 8000, language: 'en' }));
  });

  it('has no words, and costs the call nothing, when the transcriber cannot be reached', async () => {
    const stt = fakeTranscriber({ fail: 'getaddrinfo ENOTFOUND api.deepgram.com' });
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();

    expect(() => live.write(FRAME)).not.toThrow();
    expect(live.words(0)).toBe('');
  });

  it('has no words once the transcriber fails mid-call', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();
    stt.hears().onSettledSegment?.('Exit 12.');
    stt.hears().onError(new Error('socket hang up'));

    expect(live.words(0)).toBe('');
    live.write(FRAME);
    expect(stt.session.written).toHaveLength(0);
  });

  it('closes the transcriber with the call, even one still connecting', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    live.close();
    await opened();
    expect(stt.session.closed).toBe(true);

    const connected = fakeTranscriber();
    const second = new LiveWords(connected.provider, { label: 'call-2', onWords: vi.fn() });
    await opened();
    second.close();
    expect(connected.session.closed).toBe(true);
  });
});

/**
 * Words put to a turn by where in the call's audio they were said. The
 * transcriber counts the audio IT was sent, from its own first frame; the
 * call counts every frame from the first. `write(frame, atMs)` is what ties
 * the two, and `between` reads a stretch of the call's audio.
 */
describe('the live words of a stretch of the call\'s audio', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A transcriber that was first sent audio `origin` ms into the call, and has been sent `ms` of it. */
  async function listening(origin: number, ms: number) {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();
    for (let at = 0; at < ms; at += 20) live.write(FRAME, origin + at);
    return { stt, live };
  }
  /** A result, in the transcriber's own count of the audio, with each word where it was said. */
  const result = (startMs: number, endMs: number, words: Array<[string, number, number]> | null, confidence = 0.98) => ({
    startMs,
    endMs,
    confidence,
    ...(words ? { words: words.map(([word, from, to]) => ({ word, startMs: from, endMs: to })) } : {}),
  });

  it('turns the transcriber\'s positions into the call\'s by where its own audio began', async () => {
    // The transcriber came up two seconds into the call: its 1,000 ms is the call's 3,000.
    const { stt, live } = await listening(2_000, 4_000);
    stt.hears().onSettledSegment?.('A Honda Civic.', result(1_000, 2_000, [['A', 1_000, 1_100], ['Honda', 1_100, 1_500], ['Civic.', 1_500, 2_000]]));

    expect(live.positioned).toBe(true);
    expect(live.between(3_000, 4_000)).toEqual({ text: 'A Honda Civic.', final: true, confidence: 0.98, uncertain: false });
    // The same figures read as the call's own would be somewhere else entirely.
    expect(live.between(1_000, 2_000)?.text).toBe('');
  });

  it('has a turn\'s words when the transcriber settles them late, during the turn after (Deepgram late)', async () => {
    const { stt, live } = await listening(0, 6_000);
    // Turn 1 was 500-1,500 ms; turn 2 is 2,500-3,500. Turn 1's settled text arrives while turn 2 is being said.
    stt.hears().onInterimTranscript?.("I'm at 3114", result(400, 1_200, [["I'm", 500, 700], ['at', 700, 800], ['3114', 800, 1_200]]));
    stt.hears().onInterimTranscript?.('A blue', result(2_400, 3_000, [['A', 2_500, 2_600], ['blue', 2_600, 3_000]]));
    stt.hears().onSettledSegment?.("I'm at 3114 Holloway Street.", result(400, 1_600, [["I'm", 500, 700], ['at', 700, 800], ['3114', 800, 1_100], ['Holloway', 1_100, 1_300], ['Street.', 1_300, 1_500]]));

    expect(live.between(400, 1_950)).toEqual({ text: "I'm at 3114 Holloway Street.", final: true, confidence: 0.98, uncertain: false });
    // Turn 2 has its own words, and none of turn 1's: by arrival it would have had the settled text of turn 1.
    expect(live.between(2_200, 3_950)).toMatchObject({ text: 'A blue', final: false });
  });

  it('has nothing yet for a turn the transcriber has not reached, whatever arrived during it (the session first)', async () => {
    const { stt, live } = await listening(0, 6_000);
    stt.hears().onSettledSegment?.('Yes.', result(300, 900, [['Yes.', 400, 800]]));
    // The session has ended a turn at 2,000-3,000 and the transcriber has sent nothing of it.
    expect(live.between(2_000, 3_000)).toEqual({ text: '', final: false, uncertain: false });
    stt.hears().onSettledSegment?.('A Honda Civic.', result(1_900, 3_000, [['A', 2_050, 2_150], ['Honda', 2_150, 2_500], ['Civic.', 2_500, 2_900]]));
    expect(live.between(2_000, 3_000)?.text).toBe('A Honda Civic.');
  });

  it('has a turn\'s words settled before the session has ended the turn (the transcriber first)', async () => {
    const { stt, live } = await listening(0, 3_000);
    stt.hears().onSettledSegment?.('Jacob.', result(1_000, 1_800, [['Jacob.', 1_100, 1_600]]));
    // The turn is told of afterwards, with the quiet that ended it in it.
    expect(live.between(800, 2_100)).toMatchObject({ text: 'Jacob.', final: true });
  });

  it('gives each of two turns its own words when their results arrive across each other', async () => {
    const { stt, live } = await listening(0, 8_000);
    // The caller paused, was taken to have finished (1,000-2,000), and went on (2,600-3,600): one stretch to the transcriber.
    const words: Array<[string, number, number]> = [["I'm", 1_000, 1_200], ['at', 1_200, 1_300], ['5532', 1_300, 1_900], ['Big', 2_700, 2_900], ['River', 2_900, 3_200], ['Drive.', 3_200, 3_600]];
    stt.hears().onInterimTranscript?.("I'm at 5532 Big", result(900, 2_900, words.slice(0, 4)));
    stt.hears().onSettledSegment?.("I'm at 5532 Big River Drive.", result(900, 3_700, words));

    expect(live.between(900, 2_450)).toMatchObject({ text: "I'm at 5532", final: true, uncertain: false });
    expect(live.between(2_450, 4_100)).toMatchObject({ text: 'Big River Drive.', final: true, uncertain: false });
  });

  it('reads words in the order they were said, not the order their results came in', async () => {
    const { stt, live } = await listening(0, 6_000);
    stt.hears().onSettledSegment?.('Big River Drive.', result(2_000, 3_000, [['Big', 2_000, 2_300], ['River', 2_300, 2_600], ['Drive.', 2_600, 3_000]]));
    stt.hears().onSettledSegment?.("I'm at 5532", result(1_000, 2_000, [["I'm", 1_000, 1_200], ['at', 1_200, 1_300], ['5532', 1_300, 1_900]]));

    expect(live.between(900, 3_400)?.text).toBe("I'm at 5532 Big River Drive.");
  });

  it('keeps a settled text once when it arrives twice, and lets a running text that comes after it change nothing', async () => {
    const { stt, live } = await listening(0, 6_000);
    const settled = result(1_000, 2_000, [["I'm", 1_000, 1_200], ['at', 1_200, 1_300], ['5532', 1_300, 1_900]]);
    stt.hears().onSettledSegment?.("I'm at 5532", settled);
    stt.hears().onSettledSegment?.("I'm at 5532", settled);
    stt.hears().onInterimTranscript?.("I'm at", result(1_000, 1_300, [["I'm", 1_000, 1_200], ['at', 1_200, 1_300]]));

    expect(live.between(900, 2_400)).toMatchObject({ text: "I'm at 5532", final: true });
    // By arrival, too: it was said once.
    expect(live.words(0)).toBe("I'm at 5532");
  });

  it('places nothing when a result comes with no position, and says so: the words are then put to a turn by arrival', async () => {
    const { stt, live } = await listening(0, 3_000);
    stt.hears().onSettledSegment?.('A Honda Civic.');

    expect(live.positioned).toBe(false);
    expect(live.between(0, 3_000)).toBeNull();
    // The way kept for a transcriber that gives no positions.
    expect(live.words(0)).toBe('A Honda Civic.');
  });

  it('does not put to a turn a result that lies across its edge and cannot be divided: it is marked, and left out', async () => {
    const { stt, live } = await listening(0, 6_000);
    // No word-level positions, and the stretch runs from one turn into the next.
    stt.hears().onSettledSegment?.("I'm at 5532 Big River Drive.", result(1_000, 3_600, null));

    expect(live.between(900, 2_450)).toEqual({ text: '', final: false, uncertain: true });
    expect(live.between(2_450, 4_100)).toEqual({ text: '', final: false, uncertain: true });
    // Wholly inside a turn, the same result is that turn's.
    expect(live.between(900, 4_100)).toMatchObject({ text: "I'm at 5532 Big River Drive.", uncertain: false });
  });

  it('has the caller\'s next words apart from the turn just committed, though they are here before it is answered', async () => {
    const { stt, live } = await listening(0, 6_000);
    // "Yes." ended a turn (1,000-1,900); they went straight on, and those words arrive before the first turn is dealt with.
    stt.hears().onSettledSegment?.('Yes.', result(900, 1_500, [['Yes.', 1_000, 1_400]]));
    stt.hears().onInterimTranscript?.('And how long will', result(1_900, 2_900, [['And', 2_000, 2_200], ['how', 2_200, 2_400], ['long', 2_400, 2_700], ['will', 2_700, 2_900]]));

    expect(live.between(700, 1_900)).toMatchObject({ text: 'Yes.', final: true });
    expect(live.between(1_900, 3_400)).toMatchObject({ text: 'And how long will', final: false });
  });

  it('keeps placing words when more audio came than is kept while the connection opens: its count begins at the oldest frame kept', async () => {
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    // 6 s while it opens: the first second is let go, and the transcriber's count begins at 1 s of the call.
    for (let at = 0; at < 6_000; at += 20) live.write(FRAME, at);
    await opened();
    stt.hears().onSettledSegment?.('Yes.', result(900, 1_500, [['Yes.', 1_000, 1_400]]));

    expect(live.positioned).toBe(true);
    expect(live.latestPlaced()).toEqual(expect.objectContaining({ fromMs: 2_000, toMs: 2_400 }));
  });

  it('stops placing words when the transcriber says it did not send on all it was given, or places words in audio it never had', async () => {
    const dropped = await listening(0, 3_000);
    dropped.stt.hears().onSettledSegment?.('Yes.', { ...result(900, 1_500, [['Yes.', 1_000, 1_400]]), droppedMs: 400 });
    expect(dropped.live.positioned).toBe(false);

    const ahead = await listening(0, 1_000);
    ahead.stt.hears().onSettledSegment?.('Yes.', result(4_000, 4_600, [['Yes.', 4_100, 4_500]]));
    expect(ahead.live.positioned).toBe(false);
    expect(ahead.live.between(4_000, 5_000)).toBeNull();
  });

  it('says whether the words it has are a running text or settled', async () => {
    const { stt, live } = await listening(0, 3_000);
    stt.hears().onInterimTranscript?.('Jacob', result(1_000, 1_500, [['Jacob', 1_100, 1_500]]));
    expect(live.hasInterim(0)).toBe(true);
    expect(live.between(800, 2_000)).toMatchObject({ text: 'Jacob', final: false });
    stt.hears().onSettledSegment?.('Jacob.', result(1_000, 1_800, [['Jacob.', 1_100, 1_600]]));
    expect(live.hasInterim(0)).toBe(false);
    expect(live.between(800, 2_000)).toMatchObject({ text: 'Jacob.', final: true });
  });
  describe('a connection opened again in place of a stalled one (cascade fuzz seeds 534, 901, 997)', () => {
    /** The first connection heard "Highway 10, I'm" running, then stalled; the second is sent the call's audio from 2,000 ms. */
    async function reconnected(newConnectionWins: boolean) {
      const stt = fakeTranscriber();
      const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn(), ...(newConnectionWins ? { newConnectionWins } : {}) });
      await opened();
      for (let at = 0; at < 3_000; at += 20) live.write(FRAME, at);
      stt.hears().onInterimTranscript?.("Highway 10, I'm", result(1_000, 2_600, [['Highway', 1_000, 1_400], ['10,', 1_400, 1_800], ["I'm", 2_200, 2_600]]));
      const recent: Array<{ frame: Buffer; atMs: number }> = [];
      for (let at = 2_000; at < 3_000; at += 20) recent.push({ frame: FRAME, atMs: at });
      live.reconnect(recent);
      await opened();
      // Its own count begins at the call's 2,000 ms: "I'm" again, where it was said, and what followed.
      stt.hears().onSettledSegment?.("I'm on exit.", result(200, 1_000, [["I'm", 200, 600], ['on', 600, 800], ['exit.', 800, 1_000]]));
      return live;
    }

    it("takes the new connection's words for the audio it was sent, and keeps the old one's from before it", async () => {
      const live = await reconnected(true);
      expect(live.between(0, 3_200)?.text).toBe("Highway 10, I'm on exit.");
    });

    it('is as it was on the realtime path, where the option is not set', async () => {
      const live = await reconnected(false);
      expect(live.between(0, 3_200)?.text).toBe("I'm on exit.");
    });
  });
});

/**
 * A transcriber that does not say where in the audio its words lie: all there
 * is to go by is when each event arrived. `arrived` gives a turn only what
 * can be put to it that way, and says when something cannot.
 */
describe('live words put to a turn by when they arrived', () => {
  afterEach(() => vi.restoreAllMocks());

  async function listening() {
    const clock = { now: 10_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const stt = fakeTranscriber();
    const live = new LiveWords(stt.provider, { label: 'call-1', onWords: vi.fn() });
    await opened();
    return { clock, stt, live };
  }

  it('has a turn the words of the stretches first heard of since its speech began, and says whether they are settled', async () => {
    const { clock, stt, live } = await listening();
    clock.now = 20_100;
    stt.hears().onInterimTranscript?.('A Honda');
    expect(live.arrived(20_000)).toEqual({ text: 'A Honda', final: false, uncertain: false });
    clock.now = 20_900;
    stt.hears().onSettledSegment?.('A Honda Civic.');
    expect(live.arrived(20_000)).toEqual({ text: 'A Honda Civic.', final: true, uncertain: false });
  });

  it('does not give a turn the settled text of the turn before, come late: it is put to no turn, and the turn is marked', async () => {
    // Fuzz seed 207: "I'm at 3114 Holloway Street." settled while a truck went past, and was quoted as what the caller had just said.
    const { clock, stt, live } = await listening();
    clock.now = 20_100;
    stt.hears().onInterimTranscript?.("I'm at 3114");
    // The next turn's speech begins at 23,000; the settled text of the first arrives during it.
    clock.now = 23_400;
    stt.hears().onSettledSegment?.("I'm at 3114 Holloway Street.");
    expect(live.arrived(23_000)).toEqual({ text: '', final: true, uncertain: true });
    // By arrival alone it was this turn's.
    expect(live.words(23_000)).toBe("I'm at 3114 Holloway Street.");
  });

  it('does not divide one stretch that runs across the end of a turn: neither turn is given its words', async () => {
    const { clock, stt, live } = await listening();
    clock.now = 20_100;
    stt.hears().onInterimTranscript?.('I am in the 91st');
    // They went on after the turn detector had ended their turn: the same stretch grows.
    clock.now = 22_300;
    stt.hears().onInterimTranscript?.('I am in the 91st Michael Avenue.');
    expect(live.arrived(22_000)).toEqual({ text: '', final: false, uncertain: true });
  });

  it('keeps a settled text once when it comes twice, and lets a shorter running text of it that comes after change nothing', async () => {
    const { clock, stt, live } = await listening();
    clock.now = 20_100;
    stt.hears().onInterimTranscript?.("I'm at 5532 Big");
    clock.now = 20_900;
    stt.hears().onSettledSegment?.("I'm at 5532 Big River Drive.");
    clock.now = 21_200;
    stt.hears().onSettledSegment?.("I'm at 5532 Big River Drive.");
    clock.now = 21_300;
    stt.hears().onInterimTranscript?.("I'm at 5532 Big River");
    expect(live.arrived(20_000)).toEqual({ text: "I'm at 5532 Big River Drive.", final: true, uncertain: false });
    // Said twice, a line has a running text of its own before it settles again: that one is kept.
    clock.now = 23_000;
    stt.hears().onInterimTranscript?.("I'm at");
    clock.now = 23_600;
    stt.hears().onSettledSegment?.("I'm at 5532 Big River Drive.");
    expect(live.arrived(20_000).text).toBe("I'm at 5532 Big River Drive. I'm at 5532 Big River Drive.");
  });

  it('keeps two stretches apart when the settled text of the first comes after the first words of the second', async () => {
    // Fuzz seed 762: taken as one stretch, the first turn's line was kept as "need a tow.".
    const { clock, stt, live } = await listening();
    clock.now = 20_100;
    stt.hears().onInterimTranscript?.("My car won't start. I");
    clock.now = 21_500;
    stt.hears().onInterimTranscript?.('need');
    clock.now = 22_000;
    stt.hears().onSettledSegment?.('need a tow.');
    clock.now = 22_200;
    stt.hears().onSettledSegment?.("My car won't start. I");

    // The first turn (20,000 to 21,000) keeps its own line; the second has its own.
    expect(live.heardSince(20_000, 21_000)).toBe("My car won't start. I");
    expect(live.heardSince(21_000)).toBe('need a tow.');
  });

  it('takes a settled text that no running text came before as this turn\'s, unless the turn before is still owed its own', async () => {
    const { clock, stt, live } = await listening();
    clock.now = 23_400;
    stt.hears().onFinalTranscript('A Honda Civic.');
    // Nothing owed from before: it is this turn's, as it always was.
    expect(live.arrived(23_000)).toEqual({ text: 'A Honda Civic.', final: true, uncertain: false });
    // The turn before was never settled: this may be that one, come late.
    expect(live.arrived(23_000, true)).toEqual({ text: '', final: true, uncertain: true });
  });
});

describe('the live transcriber chosen by AI_REALTIME_LIVE_WORDS', () => {
  it('is none unless one is named', () => {
    expect(createLiveWordsProvider({})).toBeNull();
    expect(createLiveWordsProvider({ setting: 'off', deepgramApiKey: 'dg-key' })).toBeNull();
  });

  it('is Deepgram when named and given a key', () => {
    expect(createLiveWordsProvider({ setting: 'deepgram', deepgramApiKey: 'dg-key', deepgramModel: 'nova-3' })?.name).toBe('deepgram');
  });

  it('is none, with the call left as it was, when Deepgram is named without a key', () => {
    expect(createLiveWordsProvider({ setting: 'deepgram' })).toBeNull();
  });

  it('is AssemblyAI when named and given its key, and none without it', () => {
    expect(createLiveWordsProvider({ setting: 'assemblyai', assemblyaiApiKey: 'aai-key', deepgramApiKey: 'dg-key' })?.name).toBe('assemblyai');
    expect(createLiveWordsProvider({ setting: 'assemblyai', deepgramApiKey: 'dg-key' })).toBeNull();
  });
});

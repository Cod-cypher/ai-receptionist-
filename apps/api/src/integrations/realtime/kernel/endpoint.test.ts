import { describe, expect, it } from 'vitest';

import { initialEndpoint, judge, rhythmMs, shapeOf, step, type EndpointEffect, type EndpointState, type EndpointWords } from './endpoint';

const LOUD = 4_000;
const QUIET = 20;

/** A caller's audio, a frame at a time, with what the detector said along the way. */
class Line {
  state: EndpointState = initialEndpoint();
  atMs = 0;
  log: EndpointEffect[] = [];

  private send(event: Parameters<typeof step>[1]): EndpointEffect[] {
    const next = step(this.state, event);
    this.state = next.state;
    this.log.push(...next.effects);
    return next.effects;
  }

  audio(rms: number, ms: number): EndpointEffect[] {
    const from = this.log.length;
    for (let i = 0; i < ms / 20; i += 1) {
      this.send({ type: 'frame', atMs: this.atMs, rms, ms: 20 });
      this.atMs += 20;
    }
    return this.log.slice(from);
  }

  speaks = (ms: number) => this.audio(LOUD, ms);
  quiet = (ms: number) => this.audio(QUIET, ms);
  words = (text: string, more: Partial<EndpointWords> = {}) => this.send({ type: 'words', words: { text, settled: true, utteranceEnd: false, ...more } });
  asked = (action: string) => this.send({ type: 'question', action });
  turnEnded = () => this.send({ type: 'turn.ended', atMs: this.atMs });
  bands = () => this.log.filter((effect) => effect.type === 'endpoint').map((effect) => (effect.type === 'endpoint' ? `${effect.band}@${effect.quietMs}` : ''));
}

describe('what a line is, for telling whether it is over', () => {
  const said = (text: string): EndpointWords => ({ text, settled: true, utteranceEnd: false });

  it('reads a whole answer to the question asked, a sentence broken off, and a sound of thinking', () => {
    expect(shapeOf('CONFIRM_CALLBACK_NUMBER', said('Yes.'))).toBe('whole');
    expect(shapeOf('ASK_VEHICLE', said("It's a Honda Civic."))).toBe('whole');
    expect(shapeOf('ASK_LOCATION', said("I'm at"))).toBe('unfinished');
    expect(shapeOf('ASK_LOCATION', said('Um...'))).toBe('hesitation');
    expect(shapeOf('ASK_LOCATION', null)).toBe('none');
    // A bare yes to an open question is no answer to it: they have not begun theirs.
    expect(shapeOf('ASK_LOCATION', said('Yes.'))).not.toBe('whole');
  });
});

describe('when a stretch of speech is over', () => {
  it('is sure soon after a settled, whole answer, and says likely before that', () => {
    const line = new Line();
    line.asked('CONFIRM_CALLBACK_NUMBER');
    line.speaks(400);
    line.words('Yes.');
    line.quiet(600);
    // 220 ms for a settled whole answer, and 80 more because this speech stops dead at full level.
    expect(line.bands()).toEqual(['likely@140', 'sure@300']);
  });

  it('waits longer for words the transcriber may still change', () => {
    const line = new Line();
    line.asked('ASK_VEHICLE');
    line.speaks(900);
    line.words("It's a Honda Civic.", { settled: false });
    line.quiet(600);
    expect(line.bands()).toEqual(['likely@140', 'sure@400']);
  });

  it('never says a sentence broken off is over, nor a sound of thinking, nor a stretch with no words', () => {
    for (const text of ["I'm at", 'Um...', '']) {
      const line = new Line();
      line.asked('ASK_LOCATION');
      line.speaks(600);
      if (text) line.words(text);
      line.quiet(1_200);
      expect(line.bands()).toEqual([]);
    }
  });

  it('is only likely for words that are not plainly an answer, unless the transcriber itself marked the end', () => {
    const plain = new Line();
    plain.asked('ASK_VEHICLE');
    plain.speaks(800);
    plain.words('I was driving home from work');
    plain.quiet(900);
    expect(plain.bands()).toEqual(['likely@300']);

    const marked = new Line();
    marked.asked('ASK_VEHICLE');
    marked.speaks(800);
    marked.words('I was driving home from work', { utteranceEnd: true });
    marked.quiet(900);
    expect(marked.bands().at(-1)).toMatch(/^sure@/);
  });

  it('gives an open question more room than a yes-or-no one', () => {
    const open = new Line();
    open.asked('ASK_LOCATION');
    open.speaks(900);
    open.words('5532 Hazeldon Road.');
    open.quiet(700);
    const closed = new Line();
    closed.asked('ASK_VEHICLE');
    closed.speaks(900);
    closed.words("It's a Honda Civic.");
    closed.quiet(700);
    const sureAt = (line: Line) => Number(line.bands().find((band) => band.startsWith('sure'))!.split('@')[1]);
    expect(sureAt(open)).toBeGreaterThan(sureAt(closed));
  });

  it('rises at once when the words that make it whole arrive during the quiet', () => {
    const line = new Line();
    line.asked('CONFIRM_CALLBACK_NUMBER');
    line.speaks(400);
    line.quiet(300);
    expect(line.bands()).toEqual([]);
    line.words('Yes.');
    expect(line.bands().at(-1)).toMatch(/^sure@/);
  });

  it('takes a click for nothing: no stretch opens, and nothing is judged', () => {
    const line = new Line();
    line.asked('CONFIRM_CALLBACK_NUMBER');
    line.speaks(60);
    line.words('Yes.');
    line.quiet(800);
    expect(line.log).toEqual([]);
  });
});

describe('a caller who goes on', () => {
  it('is reported, with how long they had been quiet, when the stretch had been judged over', () => {
    const line = new Line();
    line.asked('ASK_VEHICLE');
    line.speaks(600);
    line.words("It's a Honda.");
    line.quiet(400);
    expect(line.bands().at(-1)).toMatch(/^sure@/);
    const resumed = line.speaks(300).filter((effect) => effect.type === 'resumed');
    expect(resumed).toEqual([expect.objectContaining({ afterQuietMs: 400, band: 'sure', epoch: 1 })]);
    // And the stretch is judged afresh from there.
    expect(line.state.band).toBe('wait');
    expect(line.state.epoch).toBe(1);
  });

  it('teaches the detector their rhythm: a speaker who pauses long is given longer', () => {
    expect(rhythmMs([200, 220, 240])).toBe(0);
    expect(rhythmMs([500, 520, 540, 560])).toBeGreaterThan(200);
    expect(rhythmMs([900, 900, 900])).toBe(300);
    expect(rhythmMs([900])).toBe(0);

    const line = new Line();
    line.asked('ASK_VEHICLE');
    for (let i = 0; i < 4; i += 1) {
      line.speaks(400);
      line.quiet(500);
    }
    expect(line.state.pauses).toEqual([500, 500, 500]);
    line.words("It's a Honda Civic.");
    expect(judge(line.state, 0).sureAfterMs).toBeGreaterThan(400);
  });
});

describe('the end of a stretch', () => {
  it("closes on OpenAI's end of turn, and the next speech is a new stretch", () => {
    const line = new Line();
    line.speaks(400);
    line.quiet(600);
    expect(line.turnEnded()).toEqual([expect.objectContaining({ type: 'closed', by: 'turn', epoch: 1 })]);
    line.speaks(400);
    expect(line.state.epoch).toBe(2);
    // The quiet between two stretches is no pause of theirs.
    expect(line.state.pauses).toEqual([]);
  });

  it('closes by itself after a long quiet', () => {
    const line = new Line();
    line.speaks(400);
    const effects = line.quiet(1_600);
    expect(effects).toContainEqual(expect.objectContaining({ type: 'closed', by: 'quiet' }));
    expect(line.state.open).toBe(false);
  });
});

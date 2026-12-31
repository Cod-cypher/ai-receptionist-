import { describe, expect, it } from 'vitest';

import { CHAT_PACE, DOOR_LINE, aboutTheJob, asksAboutItself, bridged, chatPace, isChat, itselfLine, leadBackWording, ofItsManner, offersTheTeam, saysTheDoor } from './small-talk';

describe('asksAboutItself', () => {
  it.each([
    ["Who are you? What's your name?", 'name'],
    ['Who am I talking to?', 'name'],
    ['Do you have a name?', 'name'],
    ["That's actually crazy. Which model are you, by the way?", 'what'],
    ['Are you a real person?', 'what'],
    ['Is this a robot?', 'what'],
    ['Am I talking to a machine?', 'what'],
    ['What are you?', 'what'],
    ['Are you ChatGPT?', 'what'],
    // The vehicle, the caller, the job: not the receptionist.
    ['Which model is it?', null],
    ["It's a Model 3.", null],
    ['My name is Daniel.', null],
    ['Who is coming to get me?', null],
    ['Do you need my name?', null],
    ['What are you asking me for?', null],
    ['Are you open today?', null],
  ])('%j -> %s', (words, asked) => {
    expect(asksAboutItself(words)).toBe(asked);
  });
});

describe('itselfLine', () => {
  it("is the business's name from its settings, never a name of its own or the model's", () => {
    expect(itselfLine('name', 'Liberty Towing')).toBe("I'm Liberty Towing's virtual receptionist.");
    expect(itselfLine('name', 'Sanders Motors')).toBe("I'm Sanders Motors' virtual receptionist.");
    expect(itselfLine('what', 'Liberty Towing')).toBe("I'm an AI receptionist for Liberty Towing, I take the calls and pass the details on to the team.");
    for (const asked of ['name', 'what'] as const) expect(itselfLine(asked, 'Acme Recovery')).not.toMatch(/gpt|claude|openai|anthropic|model|liberty/i);
  });
});

describe('aboutTheJob, offersTheTeam, ofItsManner', () => {
  it.each([
    ['So who do you think killed Bill Clinton?', false],
    ['Do you like music?', false],
    ['I just wanna maybe chat for a bit. Is that fine with you?', false],
    ['Nice weather out there, huh.', false],
    ['How much is a tow?', true],
    ['Do you take credit cards?', true],
    ['How long will the driver be?', true],
    ['Are you open on the weekend?', true],
    ['Can someone call me back?', true],
  ])('%j about the job: %s', (words, about) => {
    expect(aboutTheJob(words)).toBe(about);
  });

  it('a sentence that hands the question to the team', () => {
    expect(offersTheTeam("I'm not sure who killed Bill Clinton, and the team can tell you.")).toBe(true);
    expect(offersTheTeam('I’m not sure, but the team’ll know.')).toBe(true);
    expect(offersTheTeam("I wouldn't know about that!")).toBe(false);
    expect(offersTheTeam('Ha, fair enough.')).toBe(false);
  });

  it('a sentence about its own name or manner', () => {
    for (const one of ["I'm the receptionist for Liberty Towing, and my name isn't available.", 'I’m calm and brief so the team can handle your call quickly.', "I'm not a specific tow truck model, just our receptionist on this line.", 'I keep it short on purpose.']) expect(ofItsManner(one), one).toBe(true);
    for (const one of ['Fair enough.', "Yeah, that's fine, you can chat for a bit.", "I'm not sure about the price.", 'We can tow that.']) expect(ofItsManner(one), one).toBe(false);
  });
});

describe('chatPace', () => {
  const base = { chat: true, run: 0, jobKnown: false, hearings: 0, doorSaid: false };

  it('a turn that is not chat: the question as ever', () => {
    expect(chatPace({ ...base, chat: false })).toEqual({ type: 'question' });
  });

  it('no job known: alone, led back, alone, led back, the door once, then alone', () => {
    const seen: string[] = [];
    let hearings = 0;
    let doorSaid = false;
    for (let run = 0; run < 7; run += 1) {
      const pace = chatPace({ ...base, run, hearings, doorSaid });
      seen.push(pace.type);
      if (pace.type === 'bridge') hearings += 1;
      if (pace.type === 'door') doorSaid = true;
    }
    expect(seen).toEqual(['alone', 'bridge', 'alone', 'bridge', 'door', 'alone', 'alone']);
    expect(CHAT_PACE.noJobHearings).toBe(2);
  });

  it('a job known: on every other reply, the last hearing a plain one that moves on', () => {
    const seen: string[] = [];
    let hearings = 0;
    for (let run = 0; run < 6; run += 1) {
      const pace = chatPace({ ...base, jobKnown: true, run, hearings });
      seen.push(pace.type);
      if (pace.type === 'bridge' || pace.type === 'next') hearings += 1;
    }
    expect(seen).toEqual(['alone', 'bridge', 'alone', 'bridge', 'alone', 'next']);
    expect(CHAT_PACE.jobHearings).toBe(3);
  });

  it('the numbers given are used: none means no leading back at all', () => {
    expect(chatPace({ ...base, run: 1, noJobHearings: 0 })).toEqual({ type: 'door' });
    expect(chatPace({ ...base, run: 1, jobKnown: true, jobHearings: 1 })).toEqual({ type: 'next' });
    expect(chatPace({ ...base, run: 1, hearings: 3, noJobHearings: 4 })).toEqual({ type: 'bridge' });
  });

  it('isChat: nothing saved from the line, and nothing of the job in it', () => {
    expect(isChat('Do you like music?', false)).toBe(true);
    expect(isChat('Do you like music?', true)).toBe(false);
    expect(isChat('How much is a tow?', false)).toBe(false);
  });
});

describe('bridged, saysTheDoor', () => {
  it('leads back to the first question of the line, in other soft words each time', () => {
    expect(bridged('Where are you right now?', 0)).toBe("Whenever you're ready, where are you right now?");
    expect(bridged('Is it a tow you need, or something else? Not sure is fine too.', 1)).toBe('No rush, but is it a tow you need, or something else?');
    expect(bridged('And where are you?', 2)).toBe("When you're ready, where are you?");
    expect(bridged("I didn't get the street, what was it?", 0)).toBe("Whenever you're ready, I didn't get the street, what was it?");
  });

  it('the door line is not said after a sentence that says it', () => {
    expect(saysTheDoor(`Sure. ${DOOR_LINE}`)).toBe(true);
    expect(saysTheDoor('Sure.')).toBe(false);
  });
});

describe('leadBackWording', () => {
  const NEED = ["What's going on with the car?", 'Is it a tow you need, or something else? Not sure is fine too.'];

  it('no job known: never a wording that takes a vehicle or a fault for granted, however often', () => {
    for (let hearings = 0; hearings < 4; hearings += 1) expect(leadBackWording(NEED, 'So, a tow, or something else?', hearings, false)).toBe(NEED[1]);
  });

  it('a job known: its wordings in turn', () => {
    expect([1, 2].map((hearings) => leadBackWording(NEED, NEED[1]!, hearings, true))).toEqual([NEED[1], NEED[0]]);
  });

  it('nothing fit to say: the line as given', () => {
    expect(leadBackWording(["What's wrong with the car?"], 'So, a tow, or something else?', 0, false)).toBe('So, a tow, or something else?');
    expect(leadBackWording(['Where on {road}?'], 'And where exactly?', 0, true)).toBe('And where exactly?');
  });
});

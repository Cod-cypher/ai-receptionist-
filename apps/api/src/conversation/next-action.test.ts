import { describe, expect, it } from 'vitest';
import { ConversationState, type SlotValues } from '@towai/shared';

import { checkReply } from './guardrails';
import { ASK_PHRASINGS, MAX_ASKS, MAX_LOCATION_DETAIL_ATTEMPTS, askPhrasing, determineNextAction, readBack } from './next-action';
import { initialContext, type ConversationContext } from './types';

const CALLER = '+18174098408';

/**
 * The vehicle's make and model, and its year, are each asked for once. Most
 * of these calls are past both, so that a test about the name or the number
 * is not met with them first; the tests of those two questions use `fresh`.
 */
const VEHICLE_ASKED = { ASK_VEHICLE_DETAIL: { count: 1, turn: 0 }, ASK_VEHICLE_YEAR: { count: 1, turn: 0 } };

function ctx(values: SlotValues, extra: Partial<ConversationContext> = {}): ConversationContext {
  return { ...initialContext({ customerPhone: CALLER, ...values }), ...extra, asked: { ...VEHICLE_ASKED, ...extra.asked } };
}

/** A call on which nothing has been asked yet: the vehicle's make and model, and its year, are still to ask. */
function fresh(values: SlotValues, extra: Partial<ConversationContext> = {}): ConversationContext {
  return { ...initialContext({ customerPhone: CALLER, ...values }), ...extra };
}

const MIKE: SlotValues = {
  serviceType: 'vehicle towing',
  customerName: 'Mike',
  vehicleType: 'semi truck',
  vehicleCondition: 'broke down',
  location: 'I-95',
};
const EVERYTHING: SlotValues = { ...MIKE, location: 'I-95 near exit 42', vehicleMovable: false };

describe('determineNextAction', () => {
  it('starts with what the caller needs', () => {
    expect(determineNextAction(ctx({})).action).toBe('ASK_SERVICE_TYPE');
  });

  it('narrows down a road-only location before anything lower, and names the road', () => {
    const plan = determineNextAction(ctx(MIKE));

    expect(plan.action).toBe('ASK_LOCATION_DETAIL');
    expect(plan.ask).toContain('on I-95');
    // The failure seen live: asking for the phone number while the location was "I-95".
    expect(plan.doNotAsk).toEqual(expect.arrayContaining(['callback_number', 'movable', 'name', 'vehicle', 'destination']));
  });

  it.each([
    [{ ...MIKE, vehicleMovable: false, customerName: 'Mike' }, 'ASK_LOCATION_DETAIL'],
    [{ serviceType: 'towing', location: 'I-95' }, 'ASK_LOCATION_DETAIL'],
    [{ serviceType: 'towing' }, 'ASK_LOCATION'],
    [{ serviceType: 'towing', location: 'exit 42 on I-95' }, 'ASK_VEHICLE'],
    // What is wrong comes after the vehicle and before whether it moves: the 13 Nov calls never asked it.
    [{ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck' }, 'ASK_VEHICLE_CONDITION'],
    [{ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleMovable: true }, 'ASK_VEHICLE_CONDITION'],
    [{ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated' }, 'ASK_VEHICLE_MOVABLE'],
    [{ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated', vehicleMovable: true }, 'ASK_CUSTOMER_NAME'],
    [EVERYTHING, 'CONFIRM_CALLBACK_NUMBER'],
  ] as Array<[SlotValues, string]>)('follows the business order: %j → %s', (values, action) => {
    expect(determineNextAction(ctx(values)).action).toBe(action);
  });

  it('gives a shoulder stop a short line and a crash the full one, both with the emergency number', () => {
    const shoulder = determineNextAction(ctx(EVERYTHING, { safety: { hazard: 'being stopped on a high-speed road', issuedAtTurn: null } }), { emergencyNumber: '911' });
    expect(shoulder.action).toBe('HANDLE_SAFETY');
    expect(shoulder.ask).toContain('briefly');
    expect(shoulder.ask).toContain('911');
    expect(shoulder.ask).not.toContain('may be in danger');
    expect(shoulder.ask).toContain('Say it like: "First, are you safely off the road, away from traffic? If anyone\'s hurt, call 911 right now."');

    const crash = determineNextAction(ctx(EVERYTHING, { safety: { hazard: 'an accident', issuedAtTurn: null } }), { emergencyNumber: '911' });
    expect(crash.ask).toContain('may be in danger (an accident)');
    expect(crash.ask).toContain('everyone is safe and off the road');
    expect(crash.ask).toContain('call 911 right now.');
  });

  it('says "emergency services" when the business has no emergency number', () => {
    const plan = determineNextAction(ctx(EVERYTHING, { safety: { hazard: 'an accident', issuedAtTurn: null } }));
    expect(plan.ask).toContain('call emergency services right now.');
    expect(plan.ask).not.toContain('{number}');
  });

  it('keeps the safety advice required for the whole turn it was issued on, then moves on', () => {
    // Issued by the note before the caller's words were saved; the plan that
    // follows the save, on the same turn, must still be the advice.
    const issued = ctx(EVERYTHING, { safety: { hazard: 'fire or fuel risk', issuedAtTurn: 4 } });
    expect(determineNextAction(issued, { callerTurn: 4 }).action).toBe('HANDLE_SAFETY');
    expect(determineNextAction(issued, { callerTurn: 5 }).action).not.toBe('HANDLE_SAFETY');
    expect(determineNextAction(ctx(EVERYTHING, { safety: { hazard: 'fire or fuel risk', issuedAtTurn: null } })).action).toBe('HANDLE_SAFETY');
  });

  it('asks a tow caller whether it can roll onto the truck, not whether it needs a tow', () => {
    const tow = determineNextAction(ctx({ serviceType: 'tow', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated' }));
    expect(tow.action).toBe('ASK_VEHICLE_MOVABLE');
    expect(tow.ask).toContain('roll and steer');

    const jump = determineNextAction(ctx({ serviceType: 'jump start', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated' }));
    expect(jump.action).toBe('ASK_VEHICLE_MOVABLE');
    expect(jump.ask).toContain('can still move');
  });

  it('accepts a vague location after two attempts rather than looping', () => {
    const plan = determineNextAction(ctx(MIKE, { locationDetailAttempts: MAX_LOCATION_DETAIL_ATTEMPTS }));
    expect(plan.action).toBe('ASK_VEHICLE_MOVABLE');
    expect(plan.doNotAsk).toContain('location');
  });

  it('asks for a different number when the caller ID is not the best one', () => {
    expect(determineNextAction(ctx(EVERYTHING, { phoneNeedsCollection: true })).action).toBe('ASK_CALLBACK_NUMBER');
  });

  it('reads back once everything is confirmed, then waits for the caller', () => {
    const ready = ctx(EVERYTHING, { phoneConfirmed: true, fieldVersion: 4 });
    const readBack = determineNextAction(ready);
    expect(readBack.action).toBe('CONFIRM_DETAILS');
    expect(readBack.summary).toEqual(expect.arrayContaining([{ label: 'Location', value: 'I-95 near exit 42' }]));
    // Read word for word from the line the note gives, never phrased by the model.
    expect(readBack.ask).toContain('with the exact line given below');
    expect(readBack.ask).not.toContain('natural sentence');
    // Nothing read back is asked again: a reply still asking for the number is stopped.
    expect(readBack.doNotAsk).toEqual(expect.arrayContaining(['callback_number', 'name', 'vehicle', 'location', 'destination']));

    const waiting = determineNextAction({ ...ready, pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 } });
    expect(waiting.action).toBe('AWAIT_CONFIRMATION');
    // While they wait for a yes, a question about a detail is how one is put
    // right: none is off limits. On a real call (09ba2f2a) the caller said
    // "No", then "address", and the reply asking about the address was stopped.
    expect(waiting.doNotAsk).toEqual([]);
    expect(waiting.ask).toContain('If they say something is wrong, ask which detail and what it should be, then save it');

    // The caller said it is not right: no more "is everything right?", and no line to repeat.
    const disputed = determineNextAction(
      {
        ...ready,
        pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 },
        judgments: { confirmation: { text: 'No', callerTurn: 8, confirms: 0.02, corrects: 0.81 } },
      },
      { callerTurn: 9 },
    );
    expect(disputed.action).toBe('AWAIT_CONFIRMATION');
    expect(disputed.ask).toContain(`said something isn't right ("No")`);
    expect(disputed.ask).toContain("Don't ask whether the details are right again.");
    expect(disputed.ask).not.toContain('Say it like');
    expect(disputed.doNotAsk).toEqual([]);
    expect(disputed.because[0]).toContain('judged a correction');
    // A judgment from before the read-back is about another question.
    const earlier = determineNextAction({
      ...ready,
      pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 },
      judgments: { confirmation: { text: 'No', callerTurn: 6, confirms: 0.02, corrects: 0.81 } },
    });
    expect(earlier.ask).toContain('Say it like');

    // On the turn it is put, the caller has not heard it: it is still to be read.
    const sameTurn = determineNextAction({ ...ready, pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 } }, { callerTurn: 7 });
    expect(sameTurn.action).toBe('CONFIRM_DETAILS');
    expect(determineNextAction({ ...ready, pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 } }, { callerTurn: 8 }).action).toBe(
      'AWAIT_CONFIRMATION',
    );

    // A correction after the read-back means reading back again.
    const stale = determineNextAction({ ...ready, fieldVersion: 5, pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 } });
    expect(stale.action).toBe('CONFIRM_DETAILS');
  });

  it('puts safety advice first, with the caller\'s emergency number', () => {
    const plan = determineNextAction(ctx(MIKE, { safety: { hazard: 'being stopped on a high-speed road', issuedAtTurn: null } }), {
      emergencyNumber: '911',
    });
    expect(plan.action).toBe('HANDLE_SAFETY');
    expect(plan.ask).toContain('911');

    const handled = determineNextAction(ctx(MIKE, { safety: { hazard: 'x', issuedAtTurn: 2 } }));
    expect(handled.action).toBe('ASK_LOCATION_DETAIL');
  });

  it('does not check a detail the model was unsure of mid-call: it moves on', () => {
    // No check is planned (MAX_CLARIFICATIONS_PER_CALL is 0): the doubt is put right in the read-back.
    const plan = determineNextAction(ctx({ ...EVERYTHING }, { fieldSources: { vehicleMovable: 'unsure' } }));
    expect(plan.action).toBe('CONFIRM_CALLBACK_NUMBER');
    expect(plan.clarify).toBeUndefined();
  });

  describe('never asks the same thing for ever', () => {
    const asked = (key: string, count: number, turn: number) => ({ asked: { [key]: { count, turn } } });

    it('never asks about a value it was unsure of: the value stands, on every turn', () => {
      // The real call: "Is it on the highway, next to Ocean?" four times
      // running, to a caller who had said "yep" and then "yes".
      const unsure = { fieldSources: { location: 'unsure' as const } };
      const values = { ...EVERYTHING, location: 'on a highway, next to Ocean' };
      const key = 'CLARIFY_FIELD:location=on a highway, next to Ocean';

      expect(determineNextAction(ctx(values, unsure), { callerTurn: 5 }).action).toBe('CONFIRM_CALLBACK_NUMBER');
      expect(determineNextAction(ctx(values, { ...unsure, ...asked(key, 1, 5) }), { callerTurn: 5 }).action).not.toBe('CLARIFY_FIELD');
      expect(determineNextAction(ctx(values, { ...unsure, ...asked(key, 1, 5) }), { callerTurn: 6 }).action).not.toBe('CLARIFY_FIELD');
    });

    it('does not check a new value either: only a check of its own asks again', () => {
      const plan = determineNextAction(
        ctx({ ...EVERYTHING, location: 'Ocean Drive' }, { fieldSources: { location: 'unsure' }, ...asked('CLARIFY_FIELD:location=on a highway, next to Ocean', 1, 5) }),
        { callerTurn: 6 },
      );
      // "Ocean Drive" is asked about because nobody could drive to it, not because it was doubted.
      expect(plan.action).toBe('ASK_LOCATION_DETAIL');
      expect(plan.clarify).toBeUndefined();
    });

    it('asks a second time in different words, saying it did not get it only when it did not', () => {
      const first = determineNextAction(ctx({}), { callerTurn: 1 });
      expect(first.ask).not.toContain('asked this before');

      const second = determineNextAction(ctx({}, asked('ASK_SERVICE_TYPE', 1, 1)), { callerTurn: 2 });
      expect(second.action).toBe('ASK_SERVICE_TYPE');
      expect(second.ask).toContain("You've asked this before");
      // A caller who asked about the weather was told "I'm not sure where the vehicle is".
      expect(second.ask).toContain('answer anything else they said first');
      expect(second.ask).toContain("never say you didn't hear them when you did");
      expect(second.ask).not.toContain('say in a few words that you did not get it');
      // Different words come from the sample for the attempt, not from the model.
      expect(second.ask).toContain(`Say it like: "${ASK_PHRASINGS.ASK_SERVICE_TYPE![1]}"`);
      expect(second.ask).not.toContain(ASK_PHRASINGS.ASK_SERVICE_TYPE![0]!);
    });

    it('moves on after three turns without an answer, and does not come back to it', () => {
      // The real call of 29 September: "what kind of help do you need?" on five turns.
      const plan = determineNextAction(ctx({ vehicleType: 'Car' }, asked('ASK_SERVICE_TYPE', 3, 3)), { callerTurn: 4 });
      expect(plan.action).toBe('ASK_LOCATION');
      expect(plan.doNotAsk).toContain('service');
    });

    it('stops asking, and asks nothing else, when the caller has said nothing about a job at all', () => {
      // The real call 8b6ae0a9: "I want to talk about life", then "Where are you right now?".
      for (const times of [3, 4, 7]) {
        const plan = determineNextAction(ctx({}, asked('ASK_SERVICE_TYPE', times, times)), { callerTurn: times + 1 });
        expect(plan.action).toBe('ASK_SERVICE_TYPE');
        expect(plan.ask).toContain("Don't ask what they need again");
        expect(plan.ask).not.toContain('Say it like');
        expect(plan.doNotAsk).toContain('location');
        expect(plan.ifAnswered).toBeUndefined();
      }
      // One detail of a job, and the intake carries on as before.
      expect(determineNextAction(ctx({ location: '3114 Holloway Street' }, asked('ASK_SERVICE_TYPE', 3, 3)), { callerTurn: 4 }).action).not.toBe('ASK_SERVICE_TYPE');
    });

    describe('a detail given up on', () => {
      // The real call of 8 October: service and location were each asked three
      // times while the caller asked about the weather. The caller then answered
      // every question, and the read-back had neither.
      const ALI: SlotValues = { vehicleType: 'Car', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' };
      const ASKED = {
        ASK_SERVICE_TYPE: { count: 3, turn: 5 },
        ASK_LOCATION: { count: 3, turn: 8 },
        ASK_VEHICLE: { count: 3, turn: 12 },
        ASK_VEHICLE_MOVABLE: { count: 2, turn: 14 },
        ASK_CUSTOMER_NAME: { count: 1, turn: 15 },
      };

      it('is asked once more before the read-back, once the caller has answered something asked after it', () => {
        const plan = determineNextAction(ctx(ALI, { asked: ASKED }), { callerTurn: 16 });
        expect(plan.action).toBe('ASK_SERVICE_TYPE');
        expect(plan.ask).toContain('one last time');
        expect(plan.doNotAsk).not.toContain('service');
        expect(plan.because[0]).toContain('one last try before the read-back');
      });

      it('stays the last try for the rest of the turn it is put on, then is left for good', () => {
        const put = { ...ASKED, ASK_SERVICE_TYPE: { count: 4, turn: 16 } };
        expect(determineNextAction(ctx(ALI, { asked: put }), { callerTurn: 16 }).action).toBe('ASK_SERVICE_TYPE');

        const next = determineNextAction(ctx(ALI, { asked: put }), { callerTurn: 17 });
        expect(next.action).toBe('ASK_LOCATION');
        expect(next.ask).toContain('one last time');
        expect(next.because).toContain('serviceType asked 3 times without an answer: left for the towing team');

        const done = { ...put, ASK_LOCATION: { count: 4, turn: 17 } };
        expect(determineNextAction(ctx(ALI, { asked: done }), { callerTurn: 18 }).action).toBe('CONFIRM_CALLBACK_NUMBER');
      });

      it('is not asked again while the caller has answered nothing since', () => {
        const plan = determineNextAction(ctx({ vehicleType: 'Car' }, { asked: { ASK_SERVICE_TYPE: { count: 3, turn: 3 }, ASK_LOCATION: { count: 1, turn: 4 } } }), { callerTurn: 5 });
        expect(plan.action).toBe('ASK_LOCATION');
        expect(plan.ask).not.toContain('one last time');
        expect(plan.doNotAsk).toContain('service');
      });
    });

    it('lets the number they called from stand, unconfirmed, after three turns without an answer', () => {
      const plan = determineNextAction(ctx(EVERYTHING, asked('CONFIRM_CALLBACK_NUMBER', 3, 6)), { callerTurn: 7 });
      expect(plan.action).toBe('CONFIRM_DETAILS');
    });

    it('tells the model what a yes or no to the number question means, once it has been asked', () => {
      // The real call: "Yes." three times, nothing saved, and the question asked again each time.
      const first = determineNextAction(ctx(EVERYTHING), { callerTurn: 5 });
      expect(first.action).toBe('CONFIRM_CALLBACK_NUMBER');
      expect(first.ask).not.toContain('If they said yes');

      const again = determineNextAction(ctx(EVERYTHING, asked('CONFIRM_CALLBACK_NUMBER', 1, 5)), { callerTurn: 6 });
      expect(again.action).toBe('CONFIRM_CALLBACK_NUMBER');
      expect(again.ask).toContain('If they said yes: call update_call_information with callerIdConfirmed true and nothing else');
      expect(again.ask).toContain('callerIdConfirmed false');
      expect(again.ask).toContain('Only if they did not answer');
      expect(again.ask).toContain('Do not read the number out');
    });

    it('tells the model to save a number the caller gave, once it has asked for one', () => {
      const again = determineNextAction(ctx(EVERYTHING, { phoneNeedsCollection: true, ...asked('ASK_CALLBACK_NUMBER', 1, 5) }), { callerTurn: 6 });
      expect(again.action).toBe('ASK_CALLBACK_NUMBER');
      expect(again.ask).toContain('If they gave one: call update_call_information with it in customerPhone');
    });
  });

  describe('what is wrong with the vehicle', () => {
    // The calls of 13 November (ba50602f, fe228d39): "You also didn't ask me what was wrong with the car".
    const KNOWN: SlotValues = { serviceType: 'tow', location: 'exit 42 on I-95', vehicleMake: 'Honda', vehicleModel: 'Civic' };
    const asked = (key: string, count: number, turn: number) => ({ asked: { [key]: { count, turn } } });
    const sample = (ask: string) => /Say it like: "(.*)"$/.exec(ask)?.[1];

    it('is asked once the vehicle is known, before whether it moves, with all that comes after it to wait', () => {
      const plan = determineNextAction(ctx(KNOWN));
      expect(plan.action).toBe('ASK_VEHICLE_CONDITION');
      expect(plan.topic).toBe('condition');
      expect(sample(plan.ask)).toBe("What's wrong with it?");
      expect(plan.doNotAsk).toEqual(expect.arrayContaining(['movable', 'name', 'callback_number', 'service', 'location', 'vehicle']));
      expect(plan.because[0]).toBe('vehicleCondition missing');
    });

    it('is not asked when the caller has said it, in any words', () => {
      for (const vehicleCondition of ['flat tire', "it won't start", 'making a grinding noise']) {
        expect(determineNextAction(ctx({ ...KNOWN, vehicleCondition })).action).toBe('ASK_VEHICLE_MOVABLE');
      }
    });

    it('is asked in new words each time, then left for the towing team after three turns', () => {
      const at = (count: number) =>
        determineNextAction(ctx(KNOWN, count > 0 ? asked('ASK_VEHICLE_CONDITION', count, count + 4) : {}), { callerTurn: count + 5 });
      expect([0, 1, 2].map((count) => sample(at(count).ask))).toEqual(ASK_PHRASINGS.ASK_VEHICLE_CONDITION!.slice(0, 3));

      const givenUp = at(MAX_ASKS);
      expect(givenUp.action).toBe('ASK_VEHICLE_MOVABLE');
      expect(givenUp.doNotAsk).toContain('condition');
      expect(givenUp.because).toContain('vehicleCondition asked 3 times without an answer: left for the towing team');
    });

    it('is asked one last time before the read-back once the caller has answered since', () => {
      const answeredSince = {
        asked: { ASK_VEHICLE_CONDITION: { count: 3, turn: 7 }, ASK_VEHICLE_MOVABLE: { count: 1, turn: 8 }, ASK_CUSTOMER_NAME: { count: 1, turn: 9 } },
      };
      const plan = determineNextAction(ctx({ ...KNOWN, vehicleMovable: false, customerName: 'Ali' }, answeredSince), { callerTurn: 10 });
      expect(plan.action).toBe('ASK_VEHICLE_CONDITION');
      expect(plan.ask).toContain('one last time');
      expect(sample(plan.ask)).toBe("One more thing: what's wrong with the car?");
    });
  });

  it('closes a finished call', () => {
    expect(determineNextAction(ctx(EVERYTHING, { state: ConversationState.ENDED })).action).toBe('CLOSE');
  });
});

describe('the question named for once this one is answered', () => {
  // Real call 5176f4be: a reply to save and a second reply to ask made the
  // caller wait a median of two seconds for every answer they gave.
  const HERE: SlotValues = { serviceType: 'tow', location: 'exit 42 on I-95' };
  const TRUCK: SlotValues = { ...HERE, vehicleType: 'box truck', vehicleCondition: 'overheated' };
  const sample = (ask: string) => /Say it like: "(.*)"$/.exec(ask)?.[1];
  const followUp = (c: ConversationContext, turn?: number) => determineNextAction(c, { callerTurn: turn, emergencyNumber: '911' }).ifAnswered;

  // The follow-up of the vehicle is the one for an answer with a make and
  // model in it; see "names the question to follow the vehicle" below.
  it('after the vehicle is what is wrong with it, or the first thing after that not yet known', () => {
    expect(followUp(ctx(HERE))).toEqual({ action: 'ASK_VEHICLE_CONDITION', topic: 'condition', sample: askPhrasing('ASK_VEHICLE_CONDITION', 0) });
    expect(followUp(ctx({ ...HERE, vehicleCondition: 'overheated' }))).toEqual({
      action: 'ASK_VEHICLE_MOVABLE',
      topic: 'movable',
      sample: askPhrasing('ASK_VEHICLE_MOVABLE:tow', 0),
    });
    expect(followUp(ctx({ ...HERE, vehicleCondition: 'flat tire', vehicleMovable: false }))).toEqual({
      action: 'ASK_CUSTOMER_NAME',
      topic: 'name',
      sample: askPhrasing('ASK_CUSTOMER_NAME', 0),
    });
  });

  it('asks whether it moves in the words for the help that is saved', () => {
    const jump = followUp(ctx({ ...HERE, serviceType: 'jump start', vehicleCondition: 'overheated' }));
    expect(jump?.sample).toBe('Does it still start and drive, or is it dead?');
    expect(followUp(ctx({ ...HERE, vehicleCondition: 'overheated' }))?.sample).toBe('Does it roll and steer, or is it stuck where it is?');
  });

  it('after whether it moves is the name; after the name, only a number still to get', () => {
    expect(determineNextAction(ctx(TRUCK)).action).toBe('ASK_VEHICLE_MOVABLE');
    expect(followUp(ctx(TRUCK))).toEqual({ action: 'ASK_CUSTOMER_NAME', topic: 'name', sample: askPhrasing('ASK_CUSTOMER_NAME', 0) });

    // "Is this the best number?" is not named: on a real call (09ba2f2a) the
    // model sent the name with the number marked confirmed, unasked.
    const name = ctx({ ...TRUCK, vehicleMovable: true });
    expect(determineNextAction(name).action).toBe('ASK_CUSTOMER_NAME');
    expect(followUp(name)).toBeUndefined();
    // They have said the number they are calling from is not the one.
    expect(followUp({ ...name, phoneNeedsCollection: true })).toEqual({
      action: 'ASK_CALLBACK_NUMBER',
      topic: 'callback_number',
      sample: askPhrasing('ASK_CALLBACK_NUMBER', 0),
    });
  });

  it('after what is wrong is named only once whether it moves is known', () => {
    // "It won't start" is saved as not moving too: "does it still start and drive?" in the same breath is not listening.
    const condition = ctx({ ...HERE, vehicleType: 'box truck' });
    expect(determineNextAction(condition).action).toBe('ASK_VEHICLE_CONDITION');
    expect(followUp(condition)).toBeUndefined();

    const moves = ctx({ ...HERE, vehicleType: 'box truck', vehicleMovable: false });
    expect(determineNextAction(moves).action).toBe('ASK_VEHICLE_CONDITION');
    expect(followUp(moves)).toEqual({ action: 'ASK_CUSTOMER_NAME', topic: 'name', sample: askPhrasing('ASK_CUSTOMER_NAME', 0) });
  });

  it.each<[string, ConversationContext]>([
    ['ASK_SERVICE_TYPE', ctx({})],
    ['ASK_LOCATION', ctx({ serviceType: 'tow' })],
    ['ASK_LOCATION_DETAIL', ctx({ serviceType: 'tow', location: 'I-95' })],
    ['HANDLE_SAFETY', ctx(HERE, { safety: { hazard: 'an accident', issuedAtTurn: null } })],
    ['CONFIRM_CALLBACK_NUMBER', ctx(EVERYTHING)],
    ['ASK_CALLBACK_NUMBER', ctx(EVERYTHING, { phoneNeedsCollection: true })],
    ['CONFIRM_DETAILS', ctx(EVERYTHING, { phoneConfirmed: true })],
    ['AWAIT_CONFIRMATION', ctx(EVERYTHING, { phoneConfirmed: true, pendingConfirmation: { kind: 'details', fieldVersion: 0, callerTurn: 6 } })],
    ['CLOSE', ctx(EVERYTHING, { state: ConversationState.ENDED })],
  ])('is not named for %s', (action, c) => {
    const plan = determineNextAction(c, { callerTurn: 8, emergencyNumber: '911' });
    expect(plan.action).toBe(action);
    expect(plan).not.toHaveProperty('ifAnswered');
  });

  it('is not named when what follows is the read-back, or a detail given up on', () => {
    // The read-back is said word for word from a line only the note after the save carries.
    const lastDetail = ctx({ ...TRUCK, vehicleMovable: true }, { phoneConfirmed: true });
    expect(determineNextAction(lastDetail).action).toBe('ASK_CUSTOMER_NAME');
    expect(followUp(lastDetail)).toBeUndefined();

    // The location was given up on; the name is the first answer since, so the location gets its one last ask.
    const { location: _left, ...noLocation } = { ...TRUCK, vehicleMovable: true };
    const givenUp = ctx(noLocation, { asked: { ASK_LOCATION: { count: 3, turn: 4 } } });
    expect(determineNextAction(givenUp, { callerTurn: 6 }).action).toBe('ASK_CUSTOMER_NAME');
    expect(followUp(givenUp, 6)).toBeUndefined();
  });

  it('is said in the words for the attempt it will have', () => {
    // Asked once already, on an earlier turn, and not answered.
    const askedOnce = ctx(HERE, { asked: { ASK_VEHICLE_CONDITION: { count: 1, turn: 3 } } });
    expect(followUp(askedOnce, 5)?.sample).toBe(askPhrasing('ASK_VEHICLE_CONDITION', 1));

    // Given up on, and due its one last ask once this question is answered: counted as asked on this turn, as it will be by then.
    const lastChance = ctx({ ...HERE, vehicleType: 'box truck', customerName: 'Ali' }, { asked: { ASK_VEHICLE_CONDITION: { count: 3, turn: 7 } } });
    expect(determineNextAction(lastChance, { callerTurn: 8 }).action).toBe('ASK_VEHICLE_MOVABLE');
    expect(followUp(lastChance, 8)).toEqual({ action: 'ASK_VEHICLE_CONDITION', topic: 'condition', sample: askPhrasing('ASK_VEHICLE_CONDITION', MAX_ASKS) });
  });

  it.each<[string, ConversationContext, SlotValues]>([
    ['the vehicle', ctx(HERE), { vehicleMake: 'Honda', vehicleModel: 'Civic' }],
    ['the vehicle, with what is wrong known', ctx({ ...HERE, vehicleCondition: 'overheated' }), { vehicleType: 'sedan' }],
    ['whether it moves', ctx(TRUCK), { vehicleMovable: false }],
    ['the name, the number still to get', ctx({ ...TRUCK, vehicleMovable: true }, { phoneNeedsCollection: true }), { customerName: 'Ali' }],
    [
      'whether it moves, with a detail given up on',
      ctx({ ...HERE, vehicleType: 'box truck', customerName: 'Ali' }, { asked: { ASK_VEHICLE_CONDITION: { count: 3, turn: 7 } } }),
      { vehicleMovable: true },
    ],
  ])('is the question the plan after the save asks: %s', (_name, before, answer) => {
    const turn = 8;
    const first = determineNextAction(before, { callerTurn: turn });
    // The plan is delivered, which counts the ask; then the caller's answer is saved on the same turn.
    const count = (before.asked?.[first.action]?.count ?? 0) + 1;
    const after: ConversationContext = { ...before, values: { ...before.values, ...answer }, asked: { ...before.asked, [first.action]: { count, turn } } };
    const second = determineNextAction(after, { callerTurn: turn });

    expect(first.ifAnswered).toEqual({ action: second.action, topic: second.topic, sample: sample(second.ask) });
  });

  it('leaves nothing of the answer it supposed in the plan, nor in the context', () => {
    for (const [values, key] of [
      [HERE, 'vehicleType'],
      [{ ...HERE, vehicleType: 'box truck', vehicleMovable: false }, 'vehicleCondition'],
      [TRUCK, 'vehicleMovable'],
    ] as Array<[SlotValues, keyof SlotValues]>) {
      const before = ctx(values);
      const snapshot = JSON.stringify(before);
      const plan = determineNextAction(before, { callerTurn: 4 });

      expect(plan.ifAnswered, key).toBeDefined();
      expect(JSON.stringify(before), key).toBe(snapshot);
      expect(plan.because.join(' '), key).not.toContain(`${key}=`);
      expect(plan.summary, key).toBeUndefined();
      // The plan is what it was without a follow-up: the ask ends with its own line, and its own topic is not settled.
      expect(sample(plan.ask), key).toBe(askPhrasing(plan.action === 'ASK_VEHICLE_MOVABLE' ? 'ASK_VEHICLE_MOVABLE:tow' : plan.action, 0));
      expect(plan.settled, key).not.toContain(plan.topic);
      expect(plan.doNotAsk, key).toContain(plan.ifAnswered!.topic);
    }
    expect(determineNextAction(ctx({ ...TRUCK, vehicleMovable: true })).ask).toBe('Ask their name. Say it like: "And who am I speaking with?"');
  });
});

describe('the callback number in the read-back', () => {
  it('is labelled as the number they are calling from only once they have said yes to it', () => {
    // Confirmed with a yes, the caller never said the digits, and should not have ten of them recited.
    const confirmed = ctx(EVERYTHING, { phoneConfirmed: true, fieldSources: { customerPhone: 'caller_id' } });
    expect(readBack(confirmed)).toContainEqual({ label: 'Callback caller ID', value: CALLER });
    expect(readBack(confirmed).some((line) => line.label === 'Callback number')).toBe(false);
    expect(determineNextAction(confirmed).summary).toContainEqual({ label: 'Callback caller ID', value: CALLER });
  });

  it('keeps a number they dictated, or one never confirmed, as a number to read out', () => {
    const dictated = ctx({ ...EVERYTHING, customerPhone: '+12145550142' }, { phoneConfirmed: true, fieldSources: { customerPhone: 'stated' } });
    expect(readBack(dictated)).toContainEqual({ label: 'Callback number', value: '+12145550142' });
    // Asked three times with no answer: the caller ID stands, unconfirmed.
    expect(readBack(ctx(EVERYTHING))).toContainEqual({ label: 'Callback number', value: CALLER });
    expect(readBack(ctx(EVERYTHING, { phoneConfirmed: true }))).toContainEqual({ label: 'Callback number', value: CALLER });
  });
});

describe('why the next action was chosen', () => {
  const first = (c: ConversationContext, turn?: number) => determineNextAction(c, { callerTurn: turn }).because[0];

  it.each<[string, ConversationContext, string]>([
    ['the first missing detail', ctx({}), 'serviceType missing'],
    ['a detail asked before', ctx({ serviceType: 'tow' }, { asked: { ASK_LOCATION: { count: 2, turn: 3 } } }), 'location missing, asked 2/3 already'],
    ['a location too vague to drive to', ctx(MIKE), 'location "I-95" not precise enough to drive to'],
    ['safety advice not given yet', ctx(EVERYTHING, { safety: { hazard: 'an accident', issuedAtTurn: null } }), 'an accident: safety advice not given yet'],
    // A detail not clearly heard is no reason of its own: the next missing detail is.
    ['the next missing detail, past one not clearly heard', ctx({ serviceType: 'tow' }, { fieldSources: { serviceType: 'unsure' } }), 'location missing'],
    ['only the caller ID number', ctx(EVERYTHING), 'only the caller ID number, not confirmed'],
    ['the caller said not this number', ctx(EVERYTHING, { phoneNeedsCollection: true }), 'the caller said not this number'],
    ['everything settled', ctx(EVERYTHING, { phoneConfirmed: true }), 'everything required is saved'],
    [
      'a read-back waiting for a yes',
      ctx(EVERYTHING, { phoneConfirmed: true, pendingConfirmation: { kind: 'details', fieldVersion: 0, callerTurn: 6 } }),
      'details read back on turn 6; waiting for a clear yes',
    ],
    ['a finished call', ctx(EVERYTHING, { state: ConversationState.ENDED }), 'the call has ended'],
  ])('names %s', (_name, c, reason) => {
    expect(first(c, 7)).toContain(reason);
  });

  it('says what was given up on, and what stood when it decided', () => {
    const plan = determineNextAction(ctx({ serviceType: 'tow', location: '123 Main Street' }, { asked: { ASK_VEHICLE: { count: 3, turn: 4 } } }), { callerTurn: 7 });
    expect(plan.action).toBe('ASK_VEHICLE_CONDITION');
    expect(plan.because).toEqual(
      expect.arrayContaining([
        'vehicle asked 3 times without an answer: left for the towing team',
        expect.stringContaining('saved: customerPhone=+18174098408, serviceType=tow'),
        expect.stringContaining('location "123 Main Street": complete'),
      ]),
    );
  });
});

describe('how each ask is said', () => {
  const asked = (key: string, count: number, turn: number) => ({ asked: { [key]: { count, turn } } });
  /** The line the model is given to say: the last thing in the ask. */
  const sample = (ask: string) => /Say it like: "(.*)"$/.exec(ask)?.[1];
  const ready = ctx(EVERYTHING, { phoneConfirmed: true, fieldVersion: 4 });
  const FILL = { offer: 'a jump start, or a tow', road: 'I-95', number: '911', value: 'a Honda Civic' };
  const everySample = Object.entries(ASK_PHRASINGS).flatMap(([key, samples]) => samples.map((s) => [key, s] as const));

  it.each<[string, ConversationContext]>([
    ['ASK_SERVICE_TYPE', ctx({})],
    ['ASK_LOCATION', ctx({ serviceType: 'towing' })],
    ['ASK_LOCATION_DETAIL', ctx({ serviceType: 'towing', location: 'I-95' })],
    ['ASK_VEHICLE', ctx({ serviceType: 'towing', location: 'exit 42 on I-95' })],
    ['ASK_VEHICLE_CONDITION', ctx({ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck' })],
    ['ASK_VEHICLE_MOVABLE', ctx({ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated' })],
    ['ASK_CUSTOMER_NAME', ctx({ serviceType: 'towing', location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated', vehicleMovable: true })],
    ['CONFIRM_CALLBACK_NUMBER', ctx(EVERYTHING)],
    ['ASK_CALLBACK_NUMBER', ctx(EVERYTHING, { phoneNeedsCollection: true })],
    ['HANDLE_SAFETY', ctx(EVERYTHING, { safety: { hazard: 'an accident', issuedAtTurn: null } })],
    ['AWAIT_CONFIRMATION', { ...ready, pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 } }],
  ])('%s ends with a line to say, every placeholder filled', (action, c) => {
    const plan = determineNextAction(c, { callerTurn: 8, emergencyNumber: '911' });
    expect(plan.action).toBe(action);
    // The model does the last thing it reads: the line comes last.
    expect(plan.ask).toContain('Say it like: "');
    expect(sample(plan.ask)).toBeTruthy();
    expect(plan.ask).not.toMatch(/\{\w+\}/);
  });

  it('gives each attempt its own words, so a question is never repeated word for word', () => {
    const at = (count: number) =>
      sample(determineNextAction(ctx({ serviceType: 'towing' }, count > 0 ? asked('ASK_LOCATION', count, count) : {}), { callerTurn: count + 1 }).ask);

    expect([at(0), at(1), at(2)]).toEqual([
      'Where are you right now?',
      "What's the nearest exit, cross street, or a business you can see?",
      'Which road or street are you on?',
    ]);
    // Asked again on the same turn, it is the same ask, and the same words.
    expect(sample(determineNextAction(ctx({ serviceType: 'towing' }, asked('ASK_LOCATION', 1, 1)), { callerTurn: 1 }).ask)).toBe(at(0));
  });

  it('says the one last chance before the read-back in words not used before', () => {
    // The call of 8 October, as in the tests above: service and location given up on, then everything else answered.
    const ALI: SlotValues = { vehicleType: 'Car', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' };
    const ASKED = {
      ASK_SERVICE_TYPE: { count: 3, turn: 5 },
      ASK_LOCATION: { count: 3, turn: 8 },
      ASK_VEHICLE: { count: 3, turn: 12 },
      ASK_VEHICLE_MOVABLE: { count: 2, turn: 14 },
      ASK_CUSTOMER_NAME: { count: 1, turn: 15 },
    };
    const service = determineNextAction(ctx(ALI, { asked: ASKED }), { callerTurn: 16 });
    expect(service.ask).toContain('one last time');
    expect(sample(service.ask)).toBe(ASK_PHRASINGS.ASK_SERVICE_TYPE![MAX_ASKS]);

    const location = determineNextAction(ctx(ALI, { asked: { ...ASKED, ASK_SERVICE_TYPE: { count: 4, turn: 16 } } }), { callerTurn: 17 });
    expect(sample(location.ask)).toBe('Last thing before I pass this on: any landmark near you?');
  });

  it('never repeats a sample within an ask, and never sounds like a form', () => {
    for (const [key, samples] of Object.entries(ASK_PHRASINGS)) {
      expect(new Set(samples).size, key).toBe(samples.length);
    }
    for (const [key, line] of everySample) {
      expect(line, key).not.toMatch(/could you|please provide|what kind of help/i);
      // The eval's ROBOTIC_PHRASING.
      expect(line, key).not.toMatch(/could you (?:tell|describe|provide|let me know)|what kind of (?:help|vehicle|issue) do you|please provide|at this time|in order to/i);
      // The model, or a filler, has often just said the ack.
      expect(line, key).not.toMatch(/^(?:okay|ok|alright|all right|sure|got it|right|great|perfect)\b/i);
      // One question at a time.
      expect((line.match(/\?/g) ?? []).length, key).toBe(1);
    }
  });

  it('never promises a time, a price or a truck', () => {
    for (const [key, line] of everySample) {
      const filled = line.replace(/\{(\w+)\}/g, (_whole, name: keyof typeof FILL) => FILL[name]);
      expect(checkReply(filled), `${key}: ${filled}`).toEqual({ ok: true });
    }
  });

  it('clamps the attempt to the samples there are, and fills the placeholders it is given', () => {
    const vehicle = ASK_PHRASINGS.ASK_VEHICLE!;
    expect(askPhrasing('ASK_VEHICLE', 0)).toBe(vehicle[0]);
    expect(askPhrasing('ASK_VEHICLE', 99)).toBe(vehicle[vehicle.length - 1]);
    expect(askPhrasing('ASK_VEHICLE', -1)).toBe(vehicle[0]);
    expect(askPhrasing('ASK_LOCATION_DETAIL:highway', 0, { road: 'I-95' })).toBe('Where on I-95, an exit number, mile marker, or something you can see?');
    expect(askPhrasing('NO_SUCH_ASK', 0)).toBe('');
  });

  it('asks where on the road, in words for a highway or a street', () => {
    const highway = determineNextAction(ctx({ serviceType: 'towing', location: 'I-95' }), { callerTurn: 3 });
    expect(sample(highway.ask)).toBe('Where on I-95, an exit number, mile marker, or something you can see?');
    const again = determineNextAction(ctx({ serviceType: 'towing', location: 'I-95' }, asked('ASK_LOCATION_DETAIL', 1, 3)), { callerTurn: 4 });
    expect(sample(again.ask)).toBe("What's the nearest exit or mile marker on I-95?");

    const street = determineNextAction(ctx({ serviceType: 'towing', location: 'Main Street' }), { callerTurn: 3 });
    expect(sample(street.ask)).toBe('Where on Main Street, a house number or a cross street?');
  });

  it('asks a tow caller whether it rolls, and anyone else whether it drives', () => {
    const where = { location: 'exit 42 on I-95', vehicleType: 'box truck', vehicleCondition: 'overheated' };
    expect(sample(determineNextAction(ctx({ serviceType: 'tow', ...where })).ask)).toBe('Does it roll and steer, or is it stuck where it is?');
    expect(sample(determineNextAction(ctx({ serviceType: 'jump start', ...where })).ask)).toBe('Does it still start and drive, or is it dead?');
  });

  it('does not ask "what\'s going on" of a caller who has said what is wrong', () => {
    const plan = determineNextAction(ctx({ vehicleCondition: "won't start" }));
    expect(plan.action).toBe('ASK_SERVICE_TYPE');
    expect(plan.ask).toContain('"won\'t start"');
    expect(sample(plan.ask)).toBe('So what do you need, a tow or something else?');
  });

  it('offers the likeliest kinds of help by name', () => {
    const judgments = { service: { text: "won't start", service: 'unclear' as const, confidence: 0.5, alternatives: ['jump_start' as const, 'tow' as const] } };
    const plan = determineNextAction(ctx({}, { judgments }));
    expect(plan.ask).toContain('ask whether they need a jump start or a tow');
    expect(sample(plan.ask)).toBe('Do you need a jump start, or a tow?');
    expect(plan.because[0]).toContain('the likeliest are offered');
  });

  it.each<[string, SlotValues, Array<keyof SlotValues>, string]>([
    ['a make and model', { ...EVERYTHING, vehicleMake: 'Honda', vehicleModel: 'Civic' }, ['vehicleModel'], 'Honda Civic'],
    ['a type said letter by letter', { ...EVERYTHING, vehicleType: 'SUV' }, ['vehicleType'], 'SUV'],
    ['a name', EVERYTHING, ['customerName'], 'Mike'],
    ['a place', EVERYTHING, ['location'], 'I-95 near exit 42'],
    ['a kind of help', { ...EVERYTHING, serviceType: 'tow' }, ['serviceType'], 'tow'],
    ['a vehicle that cannot move', EVERYTHING, ['vehicleMovable'], "won't move"],
  ])('does not check %s mid-call, with or without the value in it', (_name, values, unsure, value) => {
    const fieldSources = Object.fromEntries(unsure.map((key) => [key, 'unsure' as const]));
    const plan = determineNextAction(ctx(values, { fieldSources }));
    // The doubted value is not asked about: the call goes on to the next thing, and the read-back says it.
    expect(plan.action).toBe('CONFIRM_CALLBACK_NUMBER');
    expect(plan.clarify).toBeUndefined();
    expect(sample(plan.ask)).not.toContain(value);
    expect(plan.ask).not.toMatch(/sorry/i);
  });

  it('keeps no "Sorry" in the lines for a check, nor in any other ask', () => {
    expect(askPhrasing('CLARIFY_FIELD:vehicle', 0, { value: 'a Honda Civic' })).toBe('What are you driving, a Honda Civic?');
    expect(askPhrasing('CLARIFY_FIELD:location', 0, { value: 'I-95 near exit 42' })).toBe('Where was that, I-95 near exit 42?');
    expect(askPhrasing('CLARIFY_FIELD:movable:no', 0)).toBe("So it won't move at all?");
    for (const [key, line] of everySample) expect(line, key).not.toMatch(/\bsorry\b|apolog/i);
  });

  it('gives the line to ask the number again only for when they did not answer', () => {
    // "Yes." heard three times on a real call, and the question asked again each time.
    const again = determineNextAction(ctx(EVERYTHING, asked('CONFIRM_CALLBACK_NUMBER', 1, 5)), { callerTurn: 6 });
    expect(again.ask.indexOf('If they said yes')).toBeLessThan(again.ask.indexOf('Only if they did not answer'));
    expect(again.ask.indexOf('Only if they did not answer')).toBeLessThan(again.ask.indexOf('Say it like'));
    expect(sample(again.ask)).toBe('Should we call you back on this number?');
  });

  it('asks about the read-back in other words than the read-back\'s own question', () => {
    const waits = [0, 1, 2, 3].map((count) =>
      determineNextAction(
        {
          ...ready,
          pendingConfirmation: { kind: 'details', fieldVersion: 4, callerTurn: 7 },
          ...(count > 0 ? { asked: { ...ready.asked, ...asked('AWAIT_CONFIRMATION', count, 7 + count).asked } } : {}),
        },
        { callerTurn: 8 + count },
      ),
    );
    expect(new Set(waits.map((plan) => sample(plan.ask))).size).toBe(4);
    for (const plan of waits) {
      expect(plan.ask).not.toMatch(/did i get all that right|is that all correct/i);
      expect(plan.ask.indexOf('Only on a clear yes')).toBeLessThan(plan.ask.indexOf('Say it like'));
    }
    // The read-back itself is the note's line, word for word: no line of its own here.
    const readBack = determineNextAction(ready);
    expect(readBack.ask).toContain('word for word');
    expect(readBack.ask).not.toContain('Say it like');
  });
});

describe('the make and model, and the year: each asked for by name, the last two once', () => {
  // Real call 42eea36e: "What are you driving?" - "I'm driving a Civic", and
  // the make, the model and the year were never asked for by name.
  const HERE: SlotValues = { serviceType: 'tow', location: 'exit 42 on I-95' };
  const CIVIC: SlotValues = { ...HERE, vehicleMake: 'Honda', vehicleModel: 'Civic' };
  /** Everything a lead needs but the callback number: the year is the last thing before that. */
  const SETTLED: SlotValues = { ...CIVIC, vehicleCondition: "won't start", vehicleMovable: false, customerName: 'Ali' };
  const sample = (ask: string) => /Say it like: "(.*)"$/.exec(ask)?.[1];
  const next = (c: ConversationContext, turn?: number) => determineNextAction(c, { callerTurn: turn, emergencyNumber: '911' });

  it('asks for the make and model by name', () => {
    const plan = next(fresh(HERE), 3);
    expect(plan.action).toBe('ASK_VEHICLE');
    expect(sample(plan.ask)).toBe("What's the make and model?");
    expect(plan.ask).toContain('make and model');
    expect(Object.values(ASK_PHRASINGS).flat()).not.toContain('What are you driving?');
  });

  it('asks a caller who gave only the kind of vehicle for its make and model, straight after it', () => {
    // Said in passing, before the vehicle was ever asked about: the kind is named, so they know what is meant.
    const inPassing = next(fresh({ ...HERE, vehicleType: 'Semi Truck' }), 3);
    expect(inPassing.action).toBe('ASK_VEHICLE_DETAIL');
    expect(inPassing.topic).toBe('vehicle');
    expect(sample(inPassing.ask)).toBe("What's the make and model of the semi truck?");
    expect(sample(next(fresh({ ...HERE, vehicleType: 'Suv' }), 3).ask)).toBe("What's the make and model of the SUV?");
    // Saved as the kind, and not one: it is not said back as if it were.
    expect(sample(next(fresh({ ...HERE, vehicleType: 'Red Honda' }), 3).ask)).toBe("What's the make and model of the vehicle?");
    // About the vehicle, so the vehicle is neither off limits nor settled; everything after it still waits.
    expect(inPassing.doNotAsk).not.toContain('vehicle');
    expect(inPassing.settled).not.toContain('vehicle');
    expect(inPassing.doNotAsk).toEqual(expect.arrayContaining(['condition', 'movable', 'name', 'callback_number']));

    // Said in answer to "What's the make and model?": other words, since they have just heard those.
    const asAnswer = next(fresh({ ...HERE, vehicleType: 'pickup' }, { asked: { ASK_VEHICLE: { count: 2, turn: 4 } } }), 4);
    expect(asAnswer.action).toBe('ASK_VEHICLE_DETAIL');
    expect(sample(asAnswer.ask)).toBe('Do you know the make and model?');
  });

  it('asks that once: whatever they say to it, the call moves on as it did', () => {
    const put = fresh({ ...HERE, vehicleType: 'pickup' }, { asked: { ASK_VEHICLE: { count: 2, turn: 4 }, ASK_VEHICLE_DETAIL: { count: 1, turn: 4 } } });
    // Still the question for the rest of the turn it is put on.
    expect(next(put, 4).action).toBe('ASK_VEHICLE_DETAIL');
    // The caller has spoken since ("I don't know", or nothing of use): never again.
    for (const turn of [5, 6, 12]) expect(next(put, turn).action).toBe('ASK_VEHICLE_CONDITION');
  });

  it('does not ask the year until everything a lead needs is settled, the name included', () => {
    // Asked straight after the vehicle, it put one more exchange before the
    // name: in 1,000 simulated calls, 16 fewer of those cut short left a lead.
    const order: Array<[SlotValues, string]> = [
      [CIVIC, 'ASK_VEHICLE_CONDITION'],
      [{ ...CIVIC, vehicleCondition: 'overheated' }, 'ASK_VEHICLE_MOVABLE'],
      [{ ...CIVIC, vehicleCondition: 'overheated', vehicleMovable: true }, 'ASK_CUSTOMER_NAME'],
      [{ ...CIVIC, vehicleCondition: 'overheated', vehicleMovable: true, customerName: 'Ali' }, 'ASK_VEHICLE_YEAR'],
    ];
    for (const [values, action] of order) expect(next(fresh(values), 5).action, JSON.stringify(values)).toBe(action);
    // A location still too vague to drive to comes first too.
    expect(next(fresh({ ...SETTLED, location: 'I-95' }), 5).action).toBe('ASK_LOCATION_DETAIL');
  });

  it('asks the year before the callback number, with the vehicle named again', () => {
    const plan = next(fresh(SETTLED, { asked: { ASK_VEHICLE: { count: 2, turn: 3 }, ASK_CUSTOMER_NAME: { count: 2, turn: 5 } } }), 5);
    expect(plan.action).toBe('ASK_VEHICLE_YEAR');
    expect(plan.topic).toBe('vehicle');
    // The vehicle was named turns ago: "it" would be the caller's name.
    expect(sample(plan.ask)).toBe('What year is the Civic?');
    expect(plan.ask).toContain('vehicleYear');
    expect(plan.doNotAsk).not.toContain('vehicle');
    expect(plan.settled).not.toContain('vehicle');
    // The number waits for it, and nothing already said is asked again.
    expect(plan.doNotAsk).toEqual(expect.arrayContaining(['callback_number', 'condition', 'movable', 'name', 'service', 'location']));
    expect(plan.because[0]).toContain('everything before the number is settled');

    // A make filled in from a well-known model name is a make: "a Civic" is asked its year, not its make.
    expect(next(fresh(SETTLED, { fieldSources: { vehicleMake: 'inferred' } }), 5).action).toBe('ASK_VEHICLE_YEAR');
  });

  it('says "it" only where the vehicle is what the caller has just been asked about', () => {
    // The vehicle was the last thing missing, and its question the one put on this turn.
    const last = next(fresh(SETTLED, { asked: { ASK_CUSTOMER_NAME: { count: 2, turn: 3 }, ASK_VEHICLE: { count: 2, turn: 5 } } }), 5);
    expect(sample(last.ask)).toBe('And what year is it?');
    // Or its make and model were asked for on the turn before, and have just been given.
    const afterDetail = next(fresh({ ...SETTLED, vehicleType: 'car' }, { asked: { ASK_VEHICLE_DETAIL: { count: 1, turn: 4 } } }), 5);
    expect(afterDetail.action).toBe('ASK_VEHICLE_YEAR');
    expect(sample(afterDetail.ask)).toBe('And what year is it?');
    // The vehicle question a turn ago, and the name since: named.
    const since = next(fresh(SETTLED, { asked: { ASK_VEHICLE: { count: 2, turn: 4 } } }), 5);
    expect(sample(since.ask)).toBe('What year is the Civic?');
  });

  it('never asks the year a second time, of a caller who said it, or of a vehicle with no make and model', () => {
    const put = fresh(SETTLED, { asked: { ASK_VEHICLE_YEAR: { count: 1, turn: 5 } } });
    // Due for the rest of the turn it is put on.
    expect(next(put, 5).action).toBe('ASK_VEHICLE_YEAR');
    // "I don't know", no answer, or an answer about something else: the number is next.
    for (const turn of [6, 7, 12]) expect(next(put, turn).action).toBe('CONFIRM_CALLBACK_NUMBER');

    expect(next(fresh(SETTLED, { vehicleYear: '2016' }), 5).action).toBe('CONFIRM_CALLBACK_NUMBER');
    // Only a kind, its make and model asked for and not known: no year of a vehicle with no name.
    const { vehicleMake: _make, vehicleModel: _model, ...unnamed } = SETTLED;
    expect(next(fresh({ ...unnamed, vehicleType: 'pickup' }, { asked: { ASK_VEHICLE_DETAIL: { count: 1, turn: 2 } } }), 5).action).toBe('CONFIRM_CALLBACK_NUMBER');
    // The vehicle itself given up on after three asks: nothing to ask the year of.
    expect(next(fresh(unnamed, { asked: { ASK_VEHICLE: { count: 3, turn: 4 } } }), 6).action).toBe('CONFIRM_CALLBACK_NUMBER');
  });

  it('is asked again when the caller never heard it: the ask taken back leaves it due', () => {
    // The gateway takes back an ask whose reply was stopped before the question (`ask_unheard`).
    expect(next(fresh(SETTLED), 6).action).toBe('ASK_VEHICLE_YEAR');
  });

  it('comes before the read-back also when the number is already settled, and after a detail given one last try', () => {
    expect(next(fresh(SETTLED, { phoneConfirmed: true }), 5).action).toBe('ASK_VEHICLE_YEAR');
    expect(next(fresh(SETTLED, { phoneConfirmed: true, vehicleYear: '2016' }), 5).action).toBe('CONFIRM_DETAILS');
    // What is wrong was given up on, and the caller has answered since: that last try comes first.
    const { vehicleCondition: _wrong, ...rest } = SETTLED;
    const lastTry = fresh(rest, { asked: { ASK_VEHICLE_CONDITION: { count: 3, turn: 4 }, ASK_CUSTOMER_NAME: { count: 1, turn: 5 } } });
    expect(next(lastTry, 6).action).toBe('ASK_VEHICLE_CONDITION');
  });

  it('names the question to follow the vehicle, for an answer with a make and model in it', () => {
    // The answer the question asks for. A caller who gives only a kind is
    // asked for the make and model instead: the note says which answer the
    // follow-up is for, and the gateway takes only that answer for one.
    const vehicle = next(fresh(HERE, { asked: { ASK_VEHICLE: { count: 1, turn: 3 } } }), 4);
    expect(vehicle.action).toBe('ASK_VEHICLE');
    expect(vehicle.ifAnswered).toEqual({ action: 'ASK_VEHICLE_CONDITION', topic: 'condition', sample: askPhrasing('ASK_VEHICLE_CONDITION', 0) });
    // Nothing of the stand-in answer is left in the plan.
    expect(JSON.stringify(vehicle)).not.toMatch(/"make"|"model"|vehicleMake=/);
  });

  it('names nothing to follow the vehicle when the year would be next, nor to follow either question asked once', () => {
    // The vehicle is the last thing missing: what follows a make and model is the year, which the caller may say with them.
    const { vehicleMake: _make, vehicleModel: _model, ...unnamed } = SETTLED;
    const last = next(fresh(unnamed, { asked: { ASK_VEHICLE: { count: 1, turn: 4 } } }), 5);
    expect(last.action).toBe('ASK_VEHICLE');
    expect(last).not.toHaveProperty('ifAnswered');
    // The make and model asked for once: what follows depends on whether they are given.
    expect(next(fresh({ ...HERE, vehicleType: 'pickup' }), 4)).not.toHaveProperty('ifAnswered');
    // The year: what follows it is the number, which is never named beforehand.
    expect(next(fresh(SETTLED), 5)).not.toHaveProperty('ifAnswered');
  });

  it('names no question to follow on the turn the caller answers the make and model asked once', () => {
    // They were asked for on turn 4. On turn 5 the caller is answering that,
    // and the plan is already the question after it, which they have not
    // heard: told "if it answers your question, save it and ask ...", the
    // model would save the make and model and skip this question.
    const known = { ...HERE, vehicleType: 'pickup', vehicleMovable: false };
    const answering = fresh(known, { asked: { ASK_VEHICLE: { count: 2, turn: 4 }, ASK_VEHICLE_DETAIL: { count: 1, turn: 4 } } });
    const plan = next(answering, 5);
    expect(plan.action).toBe('ASK_VEHICLE_CONDITION');
    expect(plan).not.toHaveProperty('ifAnswered');

    // A turn later that question has been put, and its follow-up is named as ever.
    const put = fresh(known, { asked: { ...answering.asked, ASK_VEHICLE_CONDITION: { count: 1, turn: 5 } } });
    expect(next(put, 6).ifAnswered).toEqual({ action: 'ASK_CUSTOMER_NAME', topic: 'name', sample: askPhrasing('ASK_CUSTOMER_NAME', 0) });
  });

  it('names the year to follow the name, so it can be asked before the name is saved', () => {
    // On real calls 42eea36e and b870cc31 the question after a save came
    // 2.6 s after the caller's last sound, against 1.6 s for a reply with
    // nothing to save. The name is the question before the year.
    const { customerName: _name, ...nameless } = SETTLED;
    const name = next(fresh(nameless, { asked: { ASK_VEHICLE: { count: 1, turn: 3 } } }), 5);
    expect(name.action).toBe('ASK_CUSTOMER_NAME');
    expect(name.ifAnswered).toEqual(expect.objectContaining({ action: 'ASK_VEHICLE_YEAR', topic: 'vehicle' }));
    expect(name.ifAnswered!.sample).toMatch(/year/i);
    // Once the year is known, what follows the name is the number, which is never named beforehand.
    expect(next(fresh(nameless, { vehicleYear: '2016', asked: { ASK_VEHICLE: { count: 1, turn: 3 } } }), 5)).not.toHaveProperty('ifAnswered');
  });

  it('says in the reasons that the year is saved', () => {
    expect(next(fresh(CIVIC, { vehicleYear: '2016' }), 4).because.join(' ')).toContain('vehicleYear=2016');
  });
});

describe('what is read back', () => {
  const ALL: SlotValues = {
    ...EVERYTHING,
    vehicleMake: 'Hyundai',
    vehicleModel: 'Sonata',
    vehicleType: undefined,
    destination: "Joe's Garage",
    additionalNotes: 'Gate code is 4412.',
  };

  it('is only what a dispatcher needs confirmed: the help, the vehicle, where it is, and the number', () => {
    // Real call 42eea36e: the name, "it can't move" and "the problem is crashed" made a read-back of ten seconds.
    const lines = readBack(ctx(ALL, { phoneConfirmed: true, fieldSources: { customerPhone: 'caller_id' } }));
    expect(lines).toEqual([
      { label: 'Service', value: 'vehicle towing' },
      { label: 'Location', value: 'I-95 near exit 42' },
      { label: 'Destination', value: "Joe's Garage" },
      { label: 'Vehicle', value: 'Hyundai Sonata' },
      { label: 'Callback caller ID', value: CALLER },
    ]);
    expect(lines.map((line) => line.label)).not.toEqual(expect.arrayContaining(['Name']));
    for (const left of ['Name', 'Vehicle movable', 'Condition', 'Notes']) expect(lines.some((line) => line.label === left), left).toBe(false);
  });

  it('has the year with the vehicle when the caller said it', () => {
    const lines = readBack(ctx(ALL, { phoneConfirmed: true, vehicleYear: '2016' }));
    expect(lines.slice(3, 5)).toEqual([
      { label: 'Vehicle year', value: '2016' },
      { label: 'Vehicle', value: 'Hyundai Sonata' },
    ]);
    // No vehicle saved (asked three times, never given): no year on its own.
    const { vehicleMake: _make, vehicleModel: _model, ...noVehicle } = ALL;
    expect(readBack(ctx(noVehicle, { vehicleYear: '2016' })).some((line) => line.label === 'Vehicle year')).toBe(false);
  });
});

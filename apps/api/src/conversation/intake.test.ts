import { describe, expect, it } from 'vitest';
import { CallEventType, EMPTY_EXTRACTION, type BusinessFacts } from '@towai/shared';

import type { CallJudgments } from '../integrations/judgment/judgment.interface';
import { UNCOUNTED_LIMIT, applyIntake, describeIntake, onlyAnAnswer, previewLocation, problemIn, type IntakeOperation } from './intake';
import { buildLeadNotes } from './lead-notes';
import { assessLocation } from './location';
import { MAX_ASKS } from './next-action';
import { ETA_ANSWER, PRICE_ANSWER } from './ready-answers';
import { reduce } from './state-machine';
import { renderReadBack } from '../integrations/realtime/spoken-lines';
import { initialContext, type ConversationContext, type Effect, type FlowConfig } from './types';

const FACTS: BusinessFacts = {
  name: 'Liberty Towing',
  phone: null,
  website: null,
  address: null,
  serviceAreas: ['Dallas', 'Fort Worth'],
  services: ['Local towing', 'Heavy-duty towing'],
  businessHoursText: null,
  isOpenNow: true,
  pricingInfo: null,
  emergencyContact: null,
  faq: [],
  tone: 'friendly',
  businessInstructions: null,
};

const CONFIG: FlowConfig = {
  facts: FACTS,
  greeting: null,
  fallbackBehavior: 'callback',
  maxAskAttempts: 3,
  maxUnclearStreak: 3,
  maxSilenceStreak: 2,
  maxTurns: 40,
};

const has = (effects: Effect[], type: Effect['type']) => effects.some((e) => e.type === type);
const logged = (effects: Effect[], event: string) => effects.some((e) => e.type === 'LOG_EVENT' && e.event === event);
/** The payloads of every event of that type logged, in order. */
const payloads = (effects: Effect[], event: string) =>
  effects.flatMap((e) => (e.type === 'LOG_EVENT' && e.event === event ? [e.payload ?? {}] : []));

/** Applies operations in order; `[op, callerTurn]` pairs model the audio turn counter. */
function run(ctx: ConversationContext, ...steps: Array<IntakeOperation | [IntakeOperation, number]>) {
  let context = ctx;
  let last = applyIntake(context, { kind: 'state' }, CONFIG);
  const effects: Effect[] = [];
  for (const step of steps) {
    const [op, callerTurn] = Array.isArray(step) ? step : [step, undefined];
    last = applyIntake(context, op, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn });
    context = last.context;
    effects.push(...last.effects);
  }
  return { context, last, effects };
}

const fresh = () => initialContext({ customerPhone: '+18174098408' });
const state = (result: { output: Record<string, unknown> }) => result.output.state as ReturnType<typeof describeIntake>;

/**
 * Every detail, at a precise off-highway address, so no safety step
 * interleaves. The vehicle with its make, model and year, so that neither of
 * the questions asked once about it comes before the number.
 */
const everything: IntakeOperation = {
  kind: 'update',
  slots: {
    serviceType: 'towing',
    location: '123 Main Street',
    vehicleMake: 'Freightliner',
    vehicleModel: 'Cascadia',
    vehicleType: 'semi truck',
    vehicleCondition: 'broke down',
    vehicleMovable: false,
    customerName: 'Mike',
  },
  vehicleYear: '2019',
};

/** A vehicle given in full, for a call that is about something else: nothing more is asked about it. */
const A_PICKUP = { vehicleMake: 'Ford', vehicleModel: 'F-150', vehicleType: 'pickup truck' };
const ITS_YEAR = '2015';

describe('update_call_information', () => {
  it('saves several details at once and reports what is missing, in order', () => {
    const { last } = run(fresh(), {
      kind: 'update',
      slots: { customerName: 'Mike', vehicleType: 'semi truck', vehicleCondition: 'engine broke down', location: 'I-95' },
    });

    expect(last.output.saved).toEqual({
      customerName: 'Mike',
      vehicleType: 'Semi Truck',
      vehicleCondition: 'engine broke down',
      location: 'I-95',
    });
    // "I-95" is saved but not precise enough, so location still counts as missing.
    expect(state(last).missing).toEqual(['serviceType', 'location', 'vehicleMovable', 'customerPhone']);
    expect(state(last).locationStatus).toBe('partial');
  });

  it('never erases a saved value with null, and discards invalid values with a reason', () => {
    const { context, last } = run(
      fresh(),
      { kind: 'update', slots: { customerName: 'Mike' } },
      { kind: 'update', slots: { customerName: null, customerPhone: 'call me maybe' } },
    );

    expect(context.values.customerName).toBe('Mike');
    expect(context.values.customerPhone).toBe('+18174098408');
    expect(last.output.rejected).toEqual([{ field: 'customerPhone', reason: 'not a valid phone number' }]);
  });

  it('refuses a word that stands for "I did not catch it", and leaves the question open', () => {
    // The real call (fe228d39): "Corolla" was heard as "Rula", the type was saved as "unsure",
    // the vehicle was never asked about again, and the read-back said "the Rula unsure".
    const result = applyIntake(fresh(), { kind: 'update', slots: { vehicleType: 'unsure', vehicleModel: 'Rula', customerName: 'N/A' } }, CONFIG);
    expect(result.context.values.vehicleType).toBeUndefined();
    expect(result.context.values.customerName).toBeUndefined();
    // "Rula" is no model anyone knows: it is not saved either, so it is never read back.
    expect(result.context.values.vehicleModel).toBeUndefined();
    const rejected = (result.output.rejected as Array<{ field: string; reason: string }>).map((r) => r.field);
    expect(rejected).toEqual(expect.arrayContaining(['vehicleType', 'customerName', 'vehicle']));
    // Nothing of the vehicle is saved: it is asked again.
    expect((result.output.state as { missing: string[] }).missing).toContain('vehicle');
  });

  it('saves a known model under its own make when the make sent is no make (real call d16a64b4)', () => {
    // "Pizza Corolla" was saved, read back to the caller and sent to the towing team.
    const result = applyIntake(fresh(), { kind: 'update', slots: { vehicleMake: 'Pizza', vehicleModel: 'Corolla' } }, CONFIG);
    expect(result.context.values.vehicleMake).toBe('Toyota');
    expect(result.context.values.vehicleModel).toBe('Corolla');
    expect(result.output.saved).toEqual({ vehicleMake: 'Toyota', vehicleModel: 'Corolla' });
    expect(result.output.rejected).toEqual([]);
    // The make was not said: it is marked as filled in.
    expect(result.context.fieldSources).toMatchObject({ vehicleMake: 'inferred', vehicleModel: 'stated' });
    expect(JSON.stringify(result.context.values)).not.toContain('Pizza');
  });

  it('saves no vehicle from a make and model that name none, and says so in a rejection', () => {
    const result = applyIntake(fresh(), { kind: 'update', slots: { vehicleMake: 'Pizza', vehicleModel: 'Zebra' } }, CONFIG);
    expect(result.context.values.vehicleMake).toBeUndefined();
    expect(result.context.values.vehicleModel).toBeUndefined();
    expect(result.output.saved).toEqual({});
    expect(result.output.rejected).toEqual([{ field: 'vehicle', reason: expect.stringContaining('"Pizza Zebra" is not a make or model we know') }]);
    // The vehicle is still to ask for.
    expect((result.output.state as { missing: string[] }).missing).toContain('vehicle');
  });

  it('merges exactly as the state machine does for the same values', () => {
    const slots = { location: 'Liberty Market', vehicleMake: 'toyota', vehicleModel: 'corolla' };
    const viaIntake = applyIntake(fresh(), { kind: 'update', slots }, CONFIG).context.values;
    const viaReducer = reduce(
      fresh(),
      { kind: 'UTTERANCE', transcript: 'x', extraction: EMPTY_EXTRACTION, accepted: { location: 'Liberty Market', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }, rejected: [] },
      CONFIG,
    ).context.values;

    expect(viaIntake).toEqual(viaReducer);
  });

  it('keeps the more specific value when a later one only drops words from it', () => {
    const { context, last, effects } = run(
      fresh(),
      { kind: 'update', slots: { vehicleType: 'semi truck' } },
      { kind: 'update', slots: { vehicleType: 'truck' } },
    );

    expect(context.values.vehicleType).toBe('Semi Truck');
    expect(last.output.keptMoreSpecific).toEqual({ vehicleType: 'Semi Truck' });
    expect(logged(effects, CallEventType.FIELD_DOWNGRADE_IGNORED)).toBe(true);
  });

  it('combines a location detail with the road it belongs to', () => {
    const { context } = run(fresh(), { kind: 'update', slots: { location: 'I-95' } }, { kind: 'update', slots: { location: 'exit 42' } });
    expect(context.values.location).toBe('I-95, exit 42');
  });

  it('records where each value came from', () => {
    const { context } = run(fresh(), {
      kind: 'update',
      slots: { vehicleMake: 'Ford', vehicleModel: 'Mustang', vehicleMovable: false },
      inferred: ['vehicleMake'],
      unsure: ['vehicleMovable'],
    });
    expect(context.fieldSources).toEqual({ vehicleMake: 'inferred', vehicleModel: 'stated', vehicleMovable: 'unsure' });

    // Re-saving an unsure value without the flag means the caller confirmed it.
    const confirmed = run(context, { kind: 'update', slots: { vehicleMovable: false } });
    expect(confirmed.context.fieldSources?.vehicleMovable).toBe('stated');
    expect(confirmed.last.output.note).toBeUndefined();
  });

  it('says so when nothing new was saved, so the reply answers what the caller said', () => {
    // A real call: "So how's the weather over there?" was saved as the number already saved.
    const resent = run(fresh(), { kind: 'update', slots: { customerPhone: '+18174098408' }, callerIdConfirmed: null });
    expect(resent.last.output.saved).toEqual({});
    expect(resent.last.output.note).toContain('Nothing new was saved');
    // "It's a plane.": nothing to save, only a field it was unsure of.
    expect(run(fresh(), { kind: 'update', slots: {}, unsure: ['vehicleType'] }).last.output.note).toContain('Nothing new was saved');

    expect(run(fresh(), { kind: 'update', slots: { customerName: 'Ali' } }).last.output.note).toBeUndefined();
    // A no to the number before the number has been asked about is no answer to anything: nothing was saved.
    expect(run(fresh(), { kind: 'update', slots: {}, callerIdConfirmed: false }).last.output.note).toContain('Nothing new was saved');
  });

  it('takes "it needs to be towed", to whether it can move or needs a tow, as the help needed when none is saved', () => {
    // A real call: "It needs to be told." saved movability only, and the read-back had no service.
    const asking: ConversationContext = { ...fresh(), asked: { ASK_VEHICLE_MOVABLE: { count: 1, turn: 15 } } };
    const update = (vehicleMovable: boolean, callerTurn: number) =>
      applyIntake(asking, { kind: 'update', slots: { vehicleMovable } }, CONFIG, { callerTurn }).context;

    const towed = update(false, 15);
    expect(towed.values.serviceType).toBe('tow');
    expect(towed.fieldSources?.serviceType).toBe('inferred');
    // Not an answer to that question, or not a tow.
    expect(update(false, 16).values.serviceType).toBeUndefined();
    expect(update(true, 15).values.serviceType).toBeUndefined();
    // Never over a service already saved.
    const saved = applyIntake({ ...asking, values: { ...asking.values, serviceType: 'jump start' } }, { kind: 'update', slots: { vehicleMovable: false } }, CONFIG, {
      callerTurn: 15,
    });
    expect(saved.context.values.serviceType).toBe('jump start');
  });
});

describe('the question after this one', () => {
  it('is on the snapshot with its line, where the plan names one, and is not where it does not', () => {
    // Real call 5176f4be: a reply to save and a second to ask made every answer cost two round trips.
    const condition = run(fresh(), [
      { kind: 'update', slots: { serviceType: 'towing', location: '123 Main Street', ...A_PICKUP, vehicleMovable: false }, vehicleYear: ITS_YEAR },
      1,
    ]);
    expect(state(condition.last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(condition.last.plan.ifAnswered).toEqual({ action: 'ASK_CUSTOMER_NAME', topic: 'name', sample: 'And who am I speaking with?' });
    expect(state(condition.last).ifAnswered).toEqual({ topic: 'name', sample: 'And who am I speaking with?' });

    // What follows the location waits on a judgment of what was said.
    const location = run(fresh(), [{ kind: 'update', slots: { serviceType: 'towing' } }, 1]);
    expect(state(location.last).nextAction).toBe('ASK_LOCATION');
    expect(state(location.last)).not.toHaveProperty('ifAnswered');

    // What follows the vehicle is named for an answer with a make and model in it: the year waits until after the name.
    const vehicle = run(fresh(), [{ kind: 'update', slots: { serviceType: 'towing', location: '123 Main Street' } }, 1]);
    expect(state(vehicle.last).nextAction).toBe('ASK_VEHICLE');
    expect(vehicle.last.plan.ifAnswered).toEqual({ action: 'ASK_VEHICLE_CONDITION', topic: 'condition', sample: "What's wrong with it?" });
    expect(state(vehicle.last).ifAnswered).toEqual({ topic: 'condition', sample: "What's wrong with it?" });
  });

  it('is the question the save then asks for', () => {
    // The note pinned when the caller's turn ends, then the save on that same turn.
    const pinned = run(
      fresh(),
      [{ kind: 'update', slots: { serviceType: 'towing', location: '123 Main Street', ...A_PICKUP, vehicleCondition: 'overheated' }, vehicleYear: ITS_YEAR }, 1],
      [{ kind: 'state' }, 2],
    );
    expect(state(pinned.last).nextAction).toBe('ASK_VEHICLE_MOVABLE');
    const named = state(pinned.last).ifAnswered!;
    expect(named.topic).toBe('name');

    const saved = run(pinned.context, [{ kind: 'update', slots: { vehicleMovable: true } }, 2]);
    expect(saved.last.plan.topic).toBe(named.topic);
    expect(state(saved.last).ask).toContain(`Say it like: "${named.sample}"`);
  });
});

describe('confirmations need the caller, not the model', () => {
  it('rejects a callback-number confirmation the caller was never asked about', () => {
    // Seen on a real call: the number was marked confirmed with no question asked.
    const { context, last, effects } = run(fresh(), [{ kind: 'update', slots: { customerName: 'Mike' }, callerIdConfirmed: true }, 1]);

    expect(context.phoneConfirmed).toBe(false);
    expect(last.output.rejected).toEqual([expect.objectContaining({ field: 'callerIdConfirmed' })]);
    expect(logged(effects, CallEventType.CONFIRMATION_REJECTED)).toBe(true);
  });

  it('accepts it only once the caller has spoken after being asked', () => {
    const asked = run(fresh(), [everything, 1]);
    expect(state(asked.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');

    const sameTurn = run(asked.context, [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 1]);
    expect(sameTurn.context.phoneConfirmed).toBe(false);

    const answered = run(asked.context, [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    expect(answered.context.phoneConfirmed).toBe(true);
  });

  it('creates the lead only after the caller answers the read-back', () => {
    // The live bug: the read-back and the "confirmation" came in one breath.
    const confirmedPhone = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    expect(state(confirmedPhone.last).nextAction).toBe('CONFIRM_DETAILS');

    const sameBreath = run(confirmedPhone.context, [{ kind: 'complete', callerConfirmed: true }, 2]);
    expect(sameBreath.last.ended).toBe(false);
    expect(has(sameBreath.effects, 'CREATE_LEAD')).toBe(false);
    expect(logged(sameBreath.effects, CallEventType.CONFIRMATION_REJECTED)).toBe(true);

    const afterYes = run(confirmedPhone.context, [{ kind: 'complete', callerConfirmed: true }, 3]);
    expect(afterYes.last.ended).toBe(true);
    expect(has(afterYes.effects, 'CREATE_LEAD')).toBe(true);
    expect(describeIntake(afterYes.context).status).toBe('submitted');
  });

  it('reads back the number they called from as that, and a number they dictated as a number', () => {
    // Confirmed with a yes, the caller never said the digits: the read-back names the number, it does not recite it.
    const confirmed = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    expect(state(confirmed.last).readBack).toContainEqual({ label: 'Callback caller ID', value: '+18174098408' });
    expect(state(confirmed.last).readBack?.some((line) => line.label === 'Callback number')).toBe(false);

    // Dictated digits can be misheard, so they are read back, before or after a yes to the caller ID.
    const dictated = run(fresh(), [everything, 1], [{ kind: 'update', slots: { customerPhone: '214 555 0142' }, callerIdConfirmed: false }, 2]);
    expect(state(dictated.last).readBack).toContainEqual({ label: 'Callback number', value: '+12145550142' });
    const changed = run(confirmed.context, [{ kind: 'update', slots: { customerPhone: '214 555 0142' } }, 3]);
    expect(state(changed.last).readBack).toContainEqual({ label: 'Callback number', value: '+12145550142' });
  });

  describe('the number they are calling from (real call 073065aa)', () => {
    // The model sent "not this number" with a save of the make and model, three questions before the number came
    // up. The caller was then asked for "the best number to call you back on", said "it's this one" three times,
    // and was asked again each time until the question ran out of tries.
    it('is not taken as refused on a no the model sends before the caller has been asked about it', () => {
      const early = run(fresh(), [{ kind: 'update', slots: { vehicleMake: 'Honda', vehicleModel: 'Civic' }, callerIdConfirmed: false }, 1]);
      expect(early.context.phoneNeedsCollection).toBe(false);
      expect(early.context.values).toMatchObject({ vehicleMake: 'Honda', vehicleModel: 'Civic' });
    });

    it('is still taken as refused when they say no to the question about it', () => {
      const asked = run(fresh(), [everything, 1]);
      expect(state(asked.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
      const refused = run(asked.context, [{ kind: 'update', slots: {}, callerIdConfirmed: false }, 2]);
      expect(refused.context.phoneNeedsCollection).toBe(true);
      expect(state(refused.last).nextAction).toBe('ASK_CALLBACK_NUMBER');
    });

    it('is settled when, asked which number to call back on, they say "this one"', () => {
      const asked = run(fresh(), [everything, 1]);
      const refused = run(asked.context, [{ kind: 'update', slots: {}, callerIdConfirmed: false }, 2]);
      for (const line of ["Yeah, it's this one, as I said.", "I said it's this one.", "The one I'm calling from.", 'Same number.']) {
        const said = run(refused.context, [{ kind: 'state' }, 3], [{ kind: 'caller_speech', text: line }, 3]);
        expect(said.context.phoneConfirmed).toBe(true);
        expect(said.context.phoneNeedsCollection).toBe(false);
      }
      // And when the model says so instead: a yes to this number is an answer to that question too.
      const byModel = run(refused.context, [{ kind: 'state' }, 3], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 3]);
      expect(byModel.context.phoneConfirmed).toBe(true);
      // "Not this one" settles nothing.
      const not = run(refused.context, [{ kind: 'state' }, 3], [{ kind: 'caller_speech', text: 'Not this one.' }, 3]);
      expect(not.context.phoneConfirmed).toBe(false);
    });
  });

  describe('a yes to "is this the best number to reach you on?" (real call 7a0baa79)', () => {
    // Asked four times. "Yeah." (written "here" by one transcriber): the model saved nothing, twice. "Obviously.":
    // read as a question. "But I did say that this is the right number to call me back": given up on as unanswered.
    const asked = () => run(fresh(), [everything, 1]);

    it('is read from the caller\'s own words, whatever the model sends', () => {
      expect(state(asked().last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
      for (const line of ['Yeah.', 'Yes.', 'Are you dumb or what? Obviously.', 'Of course.', 'But I did say that this is the right number to call me back, then why do you keep asking me?', 'This one.']) {
        const said = run(asked().context, [{ kind: 'caller_speech', text: line }, 2], [{ kind: 'state' }, 2]);
        expect(said.context.phoneConfirmed, line).toBe(true);
        expect(state(said.last).nextAction, line).not.toBe('CONFIRM_CALLBACK_NUMBER');
      }
    });

    it('is read from either transcript, and from the words that come with a save that saves nothing', () => {
      const other = run(asked().context, [{ kind: 'caller_speech', text: 'here', heard: { live: 'Yeah.', liveFinal: true, source: 'openai', disputed: true } }, 2]);
      expect(other.context.phoneConfirmed).toBe(true);
      const bySave = applyIntake(asked().context, { kind: 'update', slots: {} }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn: 2, callerSaid: 'here', callerSaidOther: 'Yeah.' });
      expect(bySave.context.phoneConfirmed).toBe(true);
      expect(state(bySave).nextAction).not.toBe('CONFIRM_CALLBACK_NUMBER');
    });

    it('is not read from a no, another number, a question, or a yes that one transcript has as a no', () => {
      for (const line of ['No.', 'No, use another one.', 'Not this one.', 'Why do you ask me that?', 'Call me on 214 555 0142.', 'Hold on.']) {
        const said = run(asked().context, [{ kind: 'caller_speech', text: line }, 2]);
        expect(said.context.phoneConfirmed, line).toBe(false);
      }
      const split = run(asked().context, [{ kind: 'caller_speech', text: 'Yeah.', heard: { live: 'No.', liveFinal: true, source: 'openai', disputed: true } }, 2]);
      expect(split.context.phoneConfirmed).toBe(false);
      // And a yes said before the question was put is a yes to something else.
      const early = run(fresh(), [{ kind: 'caller_speech', text: 'Yeah.' }, 1]);
      expect(early.context.phoneConfirmed).toBe(false);
    });
  });

  it('does not accept a confirmation of details that changed after the read-back', () => {
    const readBack = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    const changed = run(
      readBack.context,
      [{ kind: 'update', slots: { location: '125 Main Street' } }, 3],
      [{ kind: 'complete', callerConfirmed: true }, 3],
    );
    expect(has(changed.effects, 'CREATE_LEAD')).toBe(false);

    const reconfirmed = run(changed.context, [{ kind: 'complete', callerConfirmed: true }, 4]);
    expect(has(reconfirmed.effects, 'CREATE_LEAD')).toBe(true);
  });

  it('stops waiting for a yes after four turns, and sends the details unconfirmed', () => {
    // The real call: "is that all correct?" turn after turn, with a caller
    // who asked questions instead, and no end to it but the turn limit.
    let { context } = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    for (const turn of [3, 4, 5, 6]) {
      const waiting = run(context, [{ kind: 'state' }, turn]);
      expect(state(waiting.last).nextAction).toBe('AWAIT_CONFIRMATION');
      context = waiting.context;
    }

    const done = run(context, [{ kind: 'state' }, 7]);
    expect(done.last.ended).toBe(true);
    expect(has(done.effects, 'CREATE_LEAD')).toBe(true);
    expect(done.context.detailsConfirmed).toBeUndefined();
    expect(buildLeadNotes(done.context)).toContain('read back, but the caller did not confirm');
  });

  it('never ends the call on a turn whose words say no to the read-back: the no gets its reply (151e1a32 turn 21)', () => {
    let { context } = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    for (const turn of [3, 4, 5, 6]) context = run(context, [{ kind: 'state' }, turn]).context;
    const no = applyIntake(context, { kind: 'state' }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn: 7, callerSaid: 'No, no, no.' });
    expect(no.ended).toBe(false);
    expect(has(no.effects, 'CREATE_LEAD')).toBe(false);
  });

  it('refuses to complete while details are missing', () => {
    const { last, effects } = run(fresh(), { kind: 'update', slots: { customerName: 'Mike' } }, { kind: 'complete', callerConfirmed: true });
    expect(last.output.success).toBe(false);
    expect(state(last).nextAction).toBe('ASK_SERVICE_TYPE');
    expect(has(effects, 'CREATE_LEAD')).toBe(false);
  });

  it('ignores further operations once the call has ended', () => {
    const { context } = run(fresh(), everything, { kind: 'end' });
    const after = applyIntake(context, { kind: 'callback', reason: 'again' }, CONFIG);
    expect(after.ended).toBe(true);
    // Nothing happens; the attempt is only traced.
    expect(after.effects.map((e) => (e.type === 'LOG_EVENT' ? e.event : e.type))).toEqual([CallEventType.TOOL_CALL, CallEventType.NEXT_ACTION]);
    expect(payloads(after.effects, CallEventType.NEXT_ACTION)[0]).toEqual(expect.objectContaining({ action: 'CLOSE', because: expect.arrayContaining(['the call has ended']) }));
  });
});

describe('the decision trail', () => {
  it('records each tool call with what the model was told, then the next action and why', () => {
    const { last } = run(fresh(), [{ kind: 'update', slots: { serviceType: 'towing', customerName: 'Mike', location: 'Main Street' } }, 1]);
    const events = last.effects.flatMap((e) => (e.type === 'LOG_EVENT' ? [e.event] : []));

    expect(events[0]).toBe(CallEventType.TOOL_CALL);
    expect(events.at(-1)).toBe(CallEventType.NEXT_ACTION);
    const [call] = payloads(last.effects, CallEventType.TOOL_CALL);
    expect(call).toEqual(expect.objectContaining({ kind: 'update', args: expect.objectContaining({ slots: expect.objectContaining({ customerName: 'Mike' }) }) }));
    // What the model was told, without the state the note carries.
    expect(call!.output).toEqual(expect.objectContaining({ saved: expect.objectContaining({ customerName: 'Mike' }) }));
    expect(call!.output).not.toHaveProperty('state');

    const [next] = payloads(last.effects, CallEventType.NEXT_ACTION);
    expect(next).toEqual(expect.objectContaining({ after: 'update', action: state(last).nextAction }));
    expect((next!.because as string[])[0]).toContain('location "Main Street" not precise enough');
  });

  it('records nothing for what the model is never sent: a caller line, a silence tick', () => {
    const { effects } = run(fresh(), [{ kind: 'caller_speech', text: 'Hello?' }, 1], { kind: 'silence' });
    expect(logged(effects, CallEventType.NEXT_ACTION)).toBe(false);
    expect(logged(effects, CallEventType.TOOL_CALL)).toBe(false);
  });

  it('records the per-turn state request as a decision, but not as a tool call', () => {
    const { effects } = run(fresh(), [{ kind: 'state' }, 1]);
    expect(payloads(effects, CallEventType.NEXT_ACTION)).toEqual([expect.objectContaining({ after: 'state', action: 'ASK_SERVICE_TYPE' })]);
    expect(logged(effects, CallEventType.TOOL_CALL)).toBe(false);
  });
});

describe('the decision trail: judgments, risk and inferences', () => {
  it('records what the judge was asked and found, ahead of what it changed', () => {
    const judged = [{ about: 'location' as const, text: 'I-95', ms: 412, found: ['location partial (0.81)'] }];
    const result = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'tow', location: 'I-95' } }, CONFIG, { callerTurn: 1, judged });
    const events = result.effects.flatMap((e) => (e.type === 'LOG_EVENT' ? [e.event] : []));

    expect(events[0]).toBe(CallEventType.JUDGMENT);
    expect(payloads(result.effects, CallEventType.JUDGMENT)).toEqual([judged[0]]);
  });

  it('records a judgment of a caller line, though the model is not sent a plan for it', () => {
    const asked = [{ about: 'speech' as const, text: 'Hello?', ms: 300, found: [] }];
    const result = applyIntake(fresh(), { kind: 'judgment', text: 'Hello?', judgments: {}, asked }, CONFIG, { callerTurn: 1 });
    expect(payloads(result.effects, CallEventType.JUDGMENT)).toEqual(asked);
    expect(logged(result.effects, CallEventType.NEXT_ACTION)).toBe(false);
  });

  it('records a hazard once, with what found it', () => {
    const { effects } = run(
      fresh(),
      [{ kind: 'caller_speech', text: 'My car is on fire.' }, 1],
      [{ kind: 'caller_speech', text: 'It is still on fire.' }, 2],
    );
    expect(payloads(effects, CallEventType.RISK_ASSESSED)).toEqual([
      expect.objectContaining({ hazard: 'fire or fuel risk', foundBy: 'word list, in "My car is on fire."' }),
    ]);
  });

  it('records urgency reasons as they are added', () => {
    const { effects } = run(fresh(), [{ kind: 'caller_speech', text: 'I need help right now.' }, 1]);
    expect(payloads(effects, CallEventType.RISK_ASSESSED)).toEqual([
      expect.objectContaining({ urgency: 'high', reasonsAdded: ['caller needs help urgently'] }),
    ]);
  });

  it('says where a value came from when the caller did not say it', () => {
    const { effects } = run(fresh(), [{ kind: 'update', slots: { vehicleCondition: "won't start", vehicleModel: 'Mustang', vehicleMake: 'Ford' }, inferred: ['vehicleMake'] }, 1]);
    const fields = payloads(effects, CallEventType.FIELD_EXTRACTED);

    expect(fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'vehicleMovable', value: false, source: `inferred from the condition "won't start"` }),
        expect.objectContaining({ field: 'vehicleMake', source: 'inferred by the model' }),
      ]),
    );
    expect(fields.find((f) => f.field === 'vehicleModel')).not.toHaveProperty('source');
  });
});

describe('safety and urgency', () => {
  it('gives safety advice first on a highway, then moves on', () => {
    const { last } = run(fresh(), [{ kind: 'update', slots: { serviceType: 'towing', location: 'I-95 near exit 42', vehicleMovable: false } }, 1]);
    expect(state(last).nextAction).toBe('HANDLE_SAFETY');
    expect(state(last).ask).toContain('911');
    expect(state(last).urgent).toBe(true);

    const next = run(last.context, [{ kind: 'state' }, 2]);
    expect(state(next.last).nextAction).toBe('ASK_VEHICLE');
  });

  it('still requires the safety advice after a detail is saved on the turn it was issued', () => {
    // Danger heard in the transcript, after the reply to that turn. The next
    // turn's note requires the advice; the caller gives an address on that
    // turn; the model saves it first, as told. The plan that comes back with
    // the save must be the advice, not the vehicle question.
    const heard = run(
      fresh(),
      [{ kind: 'update', slots: { serviceType: 'tow' } }, 1],
      [{ kind: 'caller_speech', text: 'I need a tow, there is smoke coming from the engine' }, 1],
    );
    const note = run(heard.context, [{ kind: 'state' }, 2]);
    expect(state(note.last).nextAction).toBe('HANDLE_SAFETY');

    const saved = run(note.context, [{ kind: 'update', slots: { location: '123 Main Street' } }, 2]);
    expect(state(saved.last).nextAction).toBe('HANDLE_SAFETY');

    const complete = run(saved.context, [{ kind: 'complete', callerConfirmed: true }, 2]);
    expect(complete.last.output.reason).toContain('safety advice first');

    const later = run(saved.context, [{ kind: 'state' }, 3]);
    expect(state(later.last).nextAction).toBe('ASK_VEHICLE');
  });

  it('marks a call urgent when the caller says they need help immediately', () => {
    const { context } = run(fresh(), { kind: 'caller_speech', text: 'I need it immediately, please' });
    expect(context.urgency).toEqual({ level: 'high', reasons: ['caller needs help urgently'] });
  });

  it('has the urgency acknowledged on one turn only', () => {
    // The real call: "I understand this is urgent" on three turns running.
    const heard = run(fresh(), [{ kind: 'caller_speech', text: 'I need it immediately, please' }, 1]);
    // A caller line is not sent to the model, so it does not use the acknowledgement up.
    expect(heard.context.urgencyNotedTurn).toBeUndefined();

    const first = run(heard.context, [{ kind: 'state' }, 1]);
    expect(state(first.last)).toEqual(expect.objectContaining({ urgent: true, acknowledgeUrgency: true }));
    expect(first.context.urgencyNotedTurn).toBe(1);

    // Still due for the rest of that turn: the plan after a save is the same turn's.
    const saved = run(first.context, [{ kind: 'update', slots: { serviceType: 'towing' } }, 1]);
    expect(state(saved.last).acknowledgeUrgency).toBe(true);

    const next = run(saved.context, [{ kind: 'state' }, 2]);
    expect(state(next.last)).toEqual(expect.objectContaining({ urgent: true, acknowledgeUrgency: false }));
  });

  it('stops asking for location detail after two tries', () => {
    const partial: IntakeOperation = { kind: 'update', slots: { serviceType: 'towing', location: 'downtown' } };
    const first = run(fresh(), [partial, 1]);
    expect(state(first.last).nextAction).toBe('ASK_LOCATION_DETAIL');
    const second = run(first.context, [{ kind: 'state' }, 2]);
    expect(state(second.last).nextAction).toBe('ASK_LOCATION_DETAIL');
    const third = run(second.context, [{ kind: 'state' }, 3]);
    expect(state(third.last).nextAction).toBe('ASK_VEHICLE');
  });

  describe('a caller who says there is no more of the location to give (real call 7a0baa79)', () => {
    // "Where on 173rd Street, a house number or a cross street?" "No. That's it." (one transcriber wrote "No
    // dashes."). The model saved nothing, and the next reply was "What's the nearest cross street on 173rd Street?".
    const partial: IntakeOperation = { kind: 'update', slots: { serviceType: 'towing', location: 'downtown' } };
    const asked = () => run(fresh(), [partial, 1]);

    it('is not asked for it again: by their words as the line is written', () => {
      for (const line of ["No. That's it.", 'No.', "I don't know.", "That's all I know.", "There's no number."]) {
        const said = run(asked().context, [{ kind: 'caller_speech', text: line }, 2], [{ kind: 'state' }, 2]);
        expect(state(said.last).nextAction, line).toBe('ASK_VEHICLE');
      }
    });

    it('nor when only the second transcript has it, or when the model saves nothing on the turn', () => {
      const other = run(asked().context, [{ kind: 'caller_speech', text: 'No dashes.', heard: { live: "No. That's it.", liveFinal: true, source: 'openai', disputed: true } }, 2], [{ kind: 'state' }, 2]);
      expect(state(other.last).nextAction).toBe('ASK_VEHICLE');
      // The save arrives before the line is written: it carries the words the gateway has for the turn.
      const bySave = applyIntake(asked().context, { kind: 'update', slots: {} }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn: 2, callerSaid: 'No dashes.', callerSaidOther: "No. That's it." });
      expect(state(bySave).nextAction).toBe('ASK_VEHICLE');
    });

    it('is still asked when they gave something, or said nothing of the kind', () => {
      for (const line of ['Number 42.', 'Near the bridge.', 'Hold on.']) {
        const said = run(asked().context, [{ kind: 'caller_speech', text: line }, 2], [{ kind: 'state' }, 2]);
        expect(state(said.last).nextAction, line).toBe('ASK_LOCATION_DETAIL');
      }
    });
  });
});

describe('what the caller has already said', () => {
  const stuck: IntakeOperation = {
    kind: 'update',
    slots: { serviceType: 'tow', location: '123 Main Street', ...A_PICKUP, vehicleCondition: "won't start" },
    vehicleYear: ITS_YEAR,
  };

  it("does not ask whether a vehicle that won't start can move, and marks the answer inferred", () => {
    // The real call: "it won't start", then "can it still move, or does it need to be towed?"
    const { last, context } = run(fresh(), [stuck, 1]);
    expect(state(last).nextAction).toBe('ASK_CUSTOMER_NAME');
    expect(context.values.vehicleMovable).toBe(false);
    expect(context.fieldSources?.vehicleMovable).toBe('inferred');
    expect(buildLeadNotes(context)).toContain('Vehicle movable "no" was inferred');
  });

  it("infers it from the caller's own line when the model saved no condition", () => {
    const { context } = run(
      fresh(),
      [{ kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleType: 'pickup truck' } }, 1],
      [{ kind: 'caller_speech', text: 'The engine died on me and it is stuck in the right lane.' }, 1],
    );
    expect(context.values.vehicleMovable).toBe(false);
    expect(context.fieldSources?.vehicleMovable).toBe('inferred');
  });

  it('asks about movement when the condition says nothing about it', () => {
    const { last } = run(fresh(), [{ ...stuck, slots: { ...stuck.slots, vehicleCondition: 'making a grinding noise' } }, 1]);
    expect(state(last).nextAction).toBe('ASK_VEHICLE_MOVABLE');
  });

  it("takes the caller's own answer over the inference", () => {
    const inferred = run(fresh(), [stuck, 1]);
    const { context } = run(inferred.context, [{ kind: 'update', slots: { vehicleMovable: true } }, 2]);
    expect(context.values.vehicleMovable).toBe(true);
    expect(context.fieldSources?.vehicleMovable).toBe('stated');
  });
});

describe('business information', () => {
  it('answers from configuration only', () => {
    const { last, effects } = run(fresh(), { kind: 'business_info', topic: 'service_area', question: 'Do you cover Dallas?' });
    expect(last.output.answered).toBe(true);
    expect(last.output.fact).toContain('Dallas');
    expect(has(effects, 'CREATE_CALLBACK')).toBe(false);
  });

  it('raises one callback for questions it cannot answer', () => {
    const { last, effects } = run(
      fresh(),
      { kind: 'business_info', topic: 'hours', question: 'Are you open on Sundays?' },
      { kind: 'business_info', topic: 'contact_details', question: 'What is your address?' },
    );
    expect(last.output.answered).toBe(false);
    expect(last.output.rule).toContain('carry on from where you were');
    expect(effects.filter((e) => e.type === 'CREATE_CALLBACK')).toHaveLength(1);
  });

  it('has a ready answer for the price and the arrival time, and notes on the call what was promised', () => {
    // The real call: each of these raised a callback and "I can't confirm that".
    const { context, last, effects } = run(
      fresh(),
      { kind: 'business_info', topic: 'pricing', question: 'How much is a tow?' },
      { kind: 'business_info', topic: 'eta', question: 'When will you get here?' },
      { kind: 'business_info', topic: 'eta', question: 'How soon?' },
    );

    expect(last.output.rule).toContain(ETA_ANSWER);
    expect(effects.filter((e) => e.type === 'CREATE_CALLBACK')).toHaveLength(0);
    expect(context.callbackRaised).toBe(false);
    expect(context.callerAsked).toEqual(['price', 'eta']);
  });

  it('knows a question about the price or the time by its words, whatever topic the model gave it', () => {
    const { context, last } = run(fresh(), { kind: 'business_info', topic: null, question: 'What will it cost me?' });
    expect(last.output.rule).toContain(PRICE_ANSWER);
    expect(context.callerAsked).toEqual(['price']);
  });

  it('notes what the caller asked from what they said, with no lookup at all', () => {
    const { context } = run(fresh(), { kind: 'caller_speech', text: 'How long will it take to get someone to help me?' });
    expect(context.callerAsked).toEqual(['eta']);
    expect(run(fresh(), { kind: 'caller_speech', text: "It's a Hyundai Sonata." }).context.callerAsked).toBeUndefined();
  });

  it('changes nothing that was saved or asked: a question does not reset the intake', () => {
    const before = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;
    const after = applyIntake(before, { kind: 'business_info', topic: 'eta', question: 'How soon?' }, CONFIG, { callerTurn: 3 }).context;

    expect(after.values).toEqual(before.values);
    expect(after.pendingConfirmation).toEqual(before.pendingConfirmation);
    expect(after.phoneConfirmed).toBe(true);
    expect(after.fieldVersion).toBe(before.fieldVersion);
  });
});

describe('ending', () => {
  it('turns a complete intake into a lead even if the caller ends before confirming', () => {
    const { effects, last } = run(fresh(), everything, { kind: 'end' });
    expect(last.ended).toBe(true);
    expect(has(effects, 'CREATE_LEAD')).toBe(true);
  });

  it('turns partial details into a callback, once', () => {
    const { effects } = run(
      fresh(),
      { kind: 'update', slots: { location: 'I-95' } },
      { kind: 'callback', reason: 'wants a manager' },
      { kind: 'end' },
    );
    expect(has(effects, 'CREATE_LEAD')).toBe(false);
    expect(effects.filter((e) => e.type === 'CREATE_CALLBACK')).toHaveLength(1);
  });

  it('ends after the configured number of silences, and speech resets the count', () => {
    const once = run(fresh(), { kind: 'silence' });
    expect(once.last.ended).toBe(false);
    const reset = run(once.context, { kind: 'caller_speech', text: 'sorry, I am here' }, { kind: 'silence' });
    expect(reset.last.ended).toBe(false);
    expect(run(reset.context, { kind: 'silence' }).last.ended).toBe(true);
  });
});

describe('notes', () => {
  it('refuses the model\'s own commentary, and says why', () => {
    // The real call: seven updates, each rewriting the notes with an observation.
    for (const commentary of ['Caller feels they are being cut off, unsure why.', 'Caller confirmed they are safe.', 'The caller needs help quickly.']) {
      const { context, last } = run(fresh(), { kind: 'update', slots: { additionalNotes: commentary } });
      expect(context.values.additionalNotes).toBeUndefined();
      expect(last.output.rejected).toEqual([expect.objectContaining({ field: 'additionalNotes', reason: expect.stringContaining('observation') })]);
    }
  });

  it('keeps a message the caller asked to pass on', () => {
    const { context, last } = run(fresh(), { kind: 'update', slots: { additionalNotes: 'Gate code is 4412, call when outside.' } });
    expect(context.values.additionalNotes).toBe('Gate code is 4412, call when outside.');
    expect(last.output.rejected).toEqual([]);
  });

  it('saves the rest of an update whose notes were refused', () => {
    const { context } = run(fresh(), { kind: 'update', slots: { customerName: 'Mike', additionalNotes: 'Caller sounds stressed.' } });
    expect(context.values.customerName).toBe('Mike');
    expect(context.values.additionalNotes).toBeUndefined();
  });

  it.each([
    // Real call 42eea36e: the caller's answer to the safety check, saved as their note and sent out on the lead.
    "Yeah. Okay. And they're safe.",
    "They're safe.",
    'Everyone is fine, nobody is hurt.',
    "We're all out of the car and safe",
    // The same call, to "a house number or a cross street?".
    "No. That's it.",
    "That's it.",
    'Okay.',
    'Yes',
    "I don't know",
    'Not sure, sorry',
  ])('does not keep "%s" as a note: it only answers a question, with nothing to pass on', (answer) => {
    expect(onlyAnAnswer(answer)).toBe(true);
    const { context, last, effects } = run(fresh(), { kind: 'update', slots: { additionalNotes: answer } });
    expect(context.values.additionalNotes).toBeUndefined();
    // Dropped without a word to the model: told a detail was refused, it asks for it again.
    expect(last.output.rejected).toEqual([]);
    expect(last.output.saved).toEqual({});
    expect(last.output.note).toContain('Nothing new was saved');
    // The trail still says what happened to it.
    expect(payloads(effects, CallEventType.FIELD_REJECTED)).toEqual([expect.objectContaining({ field: 'additionalNotes', value: answer, reason: expect.stringContaining("only the caller's answer") })]);
    expect(buildLeadNotes(context) ?? '').not.toContain(answer);
  });

  it.each([
    'the car is in a parking garage, level 2',
    "We're okay, the car is in a parking garage, level 2",
    'Yes, the keys are in the glovebox',
    'Asked about the ETA.',
    'Wants to know the ETA',
    'Gate code is 4412, call when outside.',
    'Call when you arrive',
    "That's it, the blue house on the corner",
  ])('still keeps "%s": there is something in it for the driver', (note) => {
    expect(onlyAnAnswer(note)).toBe(false);
    const { context, last } = run(fresh(), { kind: 'update', slots: { additionalNotes: note } });
    expect(context.values.additionalNotes).toBe(note);
    expect(last.output.rejected).toEqual([]);
    expect(buildLeadNotes(context)).toContain(note);
  });

  it('leaves a note that describes the caller to the rule for commentary, as before', () => {
    // "caller asked about the ETA" is not an answer to a question. It was
    // already refused, and still is, as the model's own observation: that
    // the caller asked how soon is on the lead from what they said (`callerAsked`).
    expect(onlyAnAnswer('caller asked about the ETA')).toBe(false);
    const { last } = run(fresh(), { kind: 'update', slots: { additionalNotes: 'caller asked about the ETA' } });
    expect(last.output.rejected).toEqual([expect.objectContaining({ field: 'additionalNotes', reason: expect.stringContaining('observation') })]);
    const asked = run(fresh(), [{ kind: 'caller_speech', text: 'How long until someone gets here?' }, 1]);
    expect(buildLeadNotes(asked.context)).toContain('Caller asked how long it will take');
  });

  it('saves the rest of an update whose note was only an answer, and does not take it for the only thing sent', () => {
    const { context, last } = run(fresh(), { kind: 'update', slots: { customerName: 'Mike', additionalNotes: 'Okay.' } });
    expect(context.values.customerName).toBe('Mike');
    expect(context.values.additionalNotes).toBeUndefined();
    expect(last.output.saved).toEqual({ customerName: 'Mike' });
    expect(last.output).not.toHaveProperty('note');
  });

  it('does not let an answer replace a note already saved', () => {
    const { context } = run(fresh(), { kind: 'update', slots: { additionalNotes: 'Gate code is 4412.' } }, { kind: 'update', slots: { additionalNotes: "That's it." } });
    expect(context.values.additionalNotes).toBe('Gate code is 4412.');
  });
});

describe('a question while the receptionist waits for a yes', () => {
  /** Everything saved, the number confirmed on turn 2, and the details read back on that turn. */
  const readBackDone = () => run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;
  const stateAt = (ctx: ConversationContext, callerTurn: number) => applyIntake(ctx, { kind: 'state' }, CONFIG, { callerTurn });

  it('is answered first, and the details are not put in front of the model to read out again', () => {
    // The real call: "How much will it cost me?" got every detail read back, three times.
    const waiting = state(stateAt(readBackDone(), 3));

    expect(waiting.nextAction).toBe('AWAIT_CONFIRMATION');
    expect(waiting.readBack).toBeUndefined();
    expect(waiting.ask).toContain('Do NOT read them out again');
    expect(waiting.ask).toContain('answer that first');
  });

  const ASKED = 'How much will it cost me?';
  const question: CallJudgments = { move: { text: ASKED, callerTurn: -1, move: 'question', confidence: 0.99, topic: 'price' } };
  const replied = (reply: string, answered: number): CallJudgments => ({ reply: { text: ASKED, reply, answered } });
  const judge = (ctx: ConversationContext, judgments: CallJudgments, callerTurn: number) =>
    applyIntake(ctx, { kind: 'judgment', text: ASKED, judgments }, CONFIG, { callerTurn }).context;

  it('is never put to the model again once it has been answered', () => {
    // The real call, exactly: the cost was asked and answered, the caller said
    // "Yes", and the cost was answered a second time. The call never completed.
    let ctx = judge(readBackDone(), question, 3);
    ctx = judge(ctx, replied("I don't have the current price on this line. Were those details right?", 0.97), 3);

    expect(state(stateAt(ctx, 3)).callerSaid).toBeUndefined();
    expect(state(stateAt(ctx, 4)).callerSaid).toBeUndefined();
    expect(applyIntake(ctx, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 4 }).ended).toBe(true);
  });

  it('is not put to the model on a guess: until the reply has been judged, nothing is said of it', () => {
    const ctx = judge(readBackDone(), question, 3);
    expect(state(stateAt(ctx, 3)).callerSaid).toBeUndefined();
    expect(state(stateAt(ctx, 4)).callerSaid).toBeUndefined();
  });

  it('is put to the model once, on the next turn, when the reply is known to have missed it', () => {
    // The real call: "What will it cost me?" - "Is that all correct?"
    let ctx = judge(readBackDone(), question, 3);
    ctx = judge(ctx, replied('Is that all correct?', 0.04), 3);

    const next = stateAt(ctx, 4);
    expect(state(next).callerSaid).toEqual({ kind: 'question', text: ASKED });
    // More may go back to the model on that turn; after it, the matter is closed.
    expect(state(stateAt(next.context, 4)).callerSaid).toEqual({ kind: 'question', text: ASKED });
    expect(state(stateAt(next.context, 5)).callerSaid).toBeUndefined();
  });

  it('counts as answered if anything said on that turn answered it', () => {
    let ctx = judge(readBackDone(), question, 3);
    ctx = judge(ctx, replied('One moment.', 0.05), 3);
    ctx = judge(ctx, replied("One moment. I don't have the current price on this line.", 0.95), 3);
    ctx = judge(ctx, replied('One moment.', 0.05), 3); // a late, lower judgment changes nothing
    expect(ctx.judgments?.move?.answered).toBe(0.95);
    expect(state(stateAt(ctx, 4)).callerSaid).toBeUndefined();
  });

  it('is noted on the call, so the towing team keeps what was promised', () => {
    expect(judge(readBackDone(), question, 3).callerAsked).toEqual(['price']);
  });

  it('that cut the read-back short has the details finished once, after the answer', () => {
    const cut = applyIntake(readBackDone(), { kind: 'read_back_cut', heard: 'Let me read that back. Your name is Ali, you need a tow' }, CONFIG).context;

    const thisTurn = stateAt(cut, 3);
    expect(state(thisTurn).nextAction).toBe('AWAIT_CONFIRMATION');
    expect(state(thisTurn).ask).toContain('they heard only: "Let me read that back. Your name is Ali, you need a tow"');
    expect(state(thisTurn).ask).toContain('Answer what they said first');
    expect(state(thisTurn).ask).toContain("don't start it again from the beginning");
    expect(state(thisTurn).readBack).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Callback caller ID' })]));
    expect(state(thisTurn).readBackHeard).toBe('Let me read that back. Your name is Ali, you need a tow');

    // Still this turn when the answer has been looked up.
    const afterLookup = applyIntake(thisTurn.context, { kind: 'business_info', topic: null, question: 'How long?' }, CONFIG, { callerTurn: 3 });
    expect(state(afterLookup).readBack).toBeDefined();

    // From the next turn on, they have heard them.
    const nextTurn = state(stateAt(afterLookup.context, 4));
    expect(nextTurn.readBack).toBeUndefined();
    expect(nextTurn.ask).toContain('Do NOT read them out again');
  });

  it('still completes on a yes', () => {
    const waiting = stateAt(readBackDone(), 3).context;
    const done = applyIntake(waiting, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 3 });
    expect(done.ended).toBe(true);
    expect(done.context.detailsConfirmed).toBe(true);
  });

  it('ignores a cut read-back once the details have changed', () => {
    const changed = applyIntake(readBackDone(), { kind: 'update', slots: { vehicleMake: 'Ford' } }, CONFIG, { callerTurn: 3 }).context;
    const stale = { ...changed, pendingConfirmation: { ...changed.pendingConfirmation!, fieldVersion: 0 } };
    expect(applyIntake(stale, { kind: 'read_back_cut', heard: 'Let me' }, CONFIG).context.pendingConfirmation?.cutAfter).toBeUndefined();
  });
});

describe('the same question, turn after turn', () => {
  const stateAt = (ctx: ConversationContext, callerTurn: number) => applyIntake(ctx, { kind: 'state' }, CONFIG, { callerTurn });

  it('is counted once per caller turn, however often the model is told on that turn', () => {
    let ctx = stateAt(fresh(), 1).context;
    ctx = stateAt(ctx, 1).context;
    ctx = applyIntake(ctx, { kind: 'business_info', topic: 'eta', question: 'How soon?' }, CONFIG, { callerTurn: 1 }).context;
    expect(ctx.asked?.ASK_SERVICE_TYPE).toEqual({ count: 1, turn: 1 });

    ctx = stateAt(ctx, 2).context;
    expect(ctx.asked?.ASK_SERVICE_TYPE).toEqual({ count: 2, turn: 2 });
  });

  it('is not counted by the caller speaking, only by the model being told to ask', () => {
    const ctx = applyIntake(fresh(), { kind: 'caller_speech', text: 'Hello?' }, CONFIG, { callerTurn: 1 }).context;
    expect(ctx.asked).toBeUndefined();
  });

  it('is taken back when the caller heard none of the question, on the turn it was counted', () => {
    // The real call: "Where is the vehicle right now?", cut with nothing heard, was one of three asks.
    const unheard = (ctx: ConversationContext, callerTurn: number) =>
      applyIntake(ctx, { kind: 'ask_unheard', action: 'ASK_SERVICE_TYPE' }, CONFIG, { callerTurn }).context;
    const once = stateAt(fresh(), 1).context;
    expect(unheard(once, 1).asked?.ASK_SERVICE_TYPE).toBeUndefined();

    const twice = stateAt(once, 2).context;
    expect(unheard(twice, 2).asked?.ASK_SERVICE_TYPE).toEqual({ count: 1, turn: 2 });
    // Too late: the caller has had another turn since.
    expect(unheard(twice, 1).asked?.ASK_SERVICE_TYPE).toEqual({ count: 2, turn: 2 });
    // The next turn counts it as the second ask, not the third.
    expect(stateAt(unheard(twice, 2), 3).context.asked?.ASK_SERVICE_TYPE).toEqual({ count: 2, turn: 3 });
  });

  it('gives safety advice the caller talked over again on their next turn, in other words, and not a third time', () => {
    const inDanger: ConversationContext = { ...fresh(), safety: { hazard: 'an accident', issuedAtTurn: null } };
    const unheard = (ctx: ConversationContext, callerTurn: number) =>
      applyIntake(ctx, { kind: 'ask_unheard', action: 'HANDLE_SAFETY' }, CONFIG, { callerTurn }).context;

    const first = stateAt(inDanger, 1);
    expect(state(first).nextAction).toBe('HANDLE_SAFETY');
    // Heard: the intake moves on with their next turn, as it always did.
    expect(state(stateAt(first.context, 2)).nextAction).not.toBe('HANDLE_SAFETY');
    // Not the turn it was given on: nothing is taken back.
    expect(unheard(first.context, 2).safety?.issuedAtTurn).toBe(1);

    // Talked over: due again on the turn their talking began, in the second wording.
    const second = stateAt(unheard(first.context, 1), 2);
    expect(state(second).nextAction).toBe('HANDLE_SAFETY');
    expect(state(second).ask).not.toBe(state(first).ask);
    expect(second.context.safety?.issuedAtTurn).toBe(2);

    // Talked over again: there are no more words for it, and the call goes on.
    const third = stateAt(unheard(second.context, 2), 3);
    expect(state(third).nextAction).not.toBe('HANDLE_SAFETY');
  });

  it('takes back a request for more of the location too, which is given up after two', () => {
    const asked: ConversationContext = {
      ...fresh(),
      asked: { ASK_LOCATION_DETAIL: { count: 2, turn: 5 } },
      locationDetailAttempts: 2,
      locationDetailLastTurn: 5,
    };
    const back = applyIntake(asked, { kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, CONFIG, { callerTurn: 5 }).context;
    expect(back.asked?.ASK_LOCATION_DETAIL).toEqual({ count: 1, turn: 5 });
    expect(back.locationDetailAttempts).toBe(1);
    // Not the turn it was counted on: nothing is taken back.
    expect(applyIntake(asked, { kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, CONFIG, { callerTurn: 4 }).context.locationDetailAttempts).toBe(2);
  });

  it('ends: a location the model was unsure of is not asked about mid-call, and the call goes on', () => {
    // The real call, turn by turn: saved as unsure, then "Yep", "Yes", and
    // nothing saved again by the model.
    const saved = applyIntake(
      fresh(),
      { kind: 'update', slots: { serviceType: 'tow', location: '12 Ocean Drive', ...A_PICKUP, vehicleCondition: 'broke down' }, vehicleYear: ITS_YEAR, unsure: ['location'] },
      CONFIG,
      { callerTurn: 1 },
    );
    // No check of the location: the next question is put on the turn it was saved.
    expect(state(saved).nextAction).toBe('ASK_VEHICLE_MOVABLE');
    let ctx = saved.context;
    const actions: string[] = [];
    for (let turn = 2; turn <= 5; turn += 1) {
      const next = stateAt(ctx, turn);
      actions.push(state(next).nextAction);
      ctx = next.context;
    }
    expect(actions).not.toContain('CLARIFY_FIELD');
    // Each question is put twice (on turn 1 and turn 2, then turns 3 and 4) and left; the number is next.
    expect(actions).toEqual(['ASK_VEHICLE_MOVABLE', 'ASK_CUSTOMER_NAME', 'ASK_CUSTOMER_NAME', 'CONFIRM_CALLBACK_NUMBER']);
    // The lead still says it was not clearly heard.
    expect(ctx.fieldSources?.location).toBe('unsure');
  });
});

describe('a year is not a model', () => {
  it('notes the year, refuses it as the model, and asks about the vehicle again', () => {
    // The real call: "What's the model of the Honda?" - "It's twenty-twenty-two."
    const { context, last } = run(
      fresh(),
      { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleMake: 'Honda' } },
      { kind: 'update', slots: { vehicleModel: '2022' } },
    );

    expect(context.values.vehicleModel).toBeUndefined();
    // Kept as the year, with the call: the lead's notes say it, and the caller's own notes are left alone.
    expect(context.vehicleYear).toBe('2022');
    expect(context.values.additionalNotes).toBeUndefined();
    expect(buildLeadNotes(context)).toContain('Vehicle year: 2022.');
    expect(last.output.rejected).toEqual([expect.objectContaining({ field: 'vehicleModel', reason: expect.stringContaining('2022 is the year') })]);
    expect(state(last).nextAction).toBe('ASK_VEHICLE');
  });

  it('takes a year sent as the model for the year alone, once the model is saved', () => {
    // Asked "What year is the Civic?", the model sends the answer as the model again.
    const { context, last } = run(
      fresh(),
      { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleMake: 'Honda', vehicleModel: 'Civic' } },
      { kind: 'update', slots: { vehicleModel: '2016' } },
    );
    expect(context.values.vehicleModel).toBe('Civic');
    expect(context.vehicleYear).toBe('2016');
    expect(last.output.rejected).toEqual([]);
    expect(last.output.saved).toEqual({ vehicleYear: '2016' });
  });

  it('keeps what the caller asked to pass on beside the year, whichever came first', () => {
    const noteFirst = run(fresh(), { kind: 'update', slots: { additionalNotes: 'Gate code is 4412.' } }, { kind: 'update', slots: { vehicleModel: '1998' } });
    expect(noteFirst.context.values.additionalNotes).toBe('Gate code is 4412.');
    expect(buildLeadNotes(noteFirst.context)).toContain('Vehicle year: 1998.\nGate code is 4412.');

    // The year used to be a sentence of the notes, and a note saved after it replaced it.
    const yearFirst = run(fresh(), { kind: 'update', slots: { vehicleModel: '1998' } }, { kind: 'update', slots: { additionalNotes: 'Gate code is 4412.' } });
    expect(yearFirst.context.vehicleYear).toBe('1998');
    expect(buildLeadNotes(yearFirst.context)).toContain('Vehicle year: 1998.\nGate code is 4412.');
  });

  it.each([
    ['Sonata 2016', 'Sonata', '2016'],
    ['2016 Sonata', 'Sonata', '2016'],
    ['F-150 1998', 'F-150', '1998'],
  ])('takes the year out of a model saved with it ("%s"), and asks nothing again', (sent, model, year) => {
    // The real call 61fb40a9: "It's a Hyundai Sonata 2016." was read back as "the Hyundai Sonata 2016".
    const { context, last } = run(
      fresh(),
      { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street' } },
      { kind: 'update', slots: { vehicleMake: 'Hyundai', vehicleModel: sent } },
    );

    expect(context.values.vehicleModel).toBe(model);
    expect(context.vehicleYear).toBe(year);
    expect(context.values.additionalNotes).toBeUndefined();
    expect(buildLeadNotes(context)).toContain(`Vehicle year: ${year}.`);
    expect(last.output.rejected).toEqual([]);
    // Neither the vehicle nor its year: the caller has said both.
    expect(state(last).nextAction).toBe('ASK_VEHICLE_CONDITION');
  });

  it('takes it out of the make as well', () => {
    const { context } = run(fresh(), { kind: 'update', slots: { vehicleMake: '2016 Hyundai', vehicleModel: 'Sonata' } });
    expect(context.values.vehicleMake).toBe('Hyundai');
    expect(context.vehicleYear).toBe('2016');
  });

  it('leaves a model with a number in it alone', () => {
    const { context } = run(fresh(), { kind: 'update', slots: { vehicleMake: 'Mazda', vehicleModel: '3' } }, { kind: 'update', slots: { vehicleModel: 'F-150' } });
    expect(context.values.vehicleModel).toBe('F-150');
    expect(context.vehicleYear).toBeUndefined();
  });
});

describe('a question the caller did not catch', () => {
  // Real call ca8243f5: two "What?"s were each counted as a try at what help the caller
  // needed; it was given up on before they said "My car is stuck".
  const tries = (ctx: ConversationContext) => ctx.asked?.ASK_SERVICE_TYPE?.count ?? 0;
  const what: IntakeOperation = { kind: 'caller_speech', text: 'What?' };

  it('is not counted as a try, whether the line comes after the turn\'s state or before it', () => {
    const asked = run(fresh(), [{ kind: 'state' }, 1], [{ kind: 'state' }, 2]).context;
    expect(tries(asked)).toBe(2);
    const again = run(asked, [what, 2]).context;
    expect(again.asked?.ASK_SERVICE_TYPE).toEqual({ count: 1, turn: 2 });
    // The line in before the turn's state is read.
    const early = run(fresh(), [{ kind: 'state' }, 1], [what, 2], [{ kind: 'state' }, 2]).context;
    expect(early.asked?.ASK_SERVICE_TYPE).toEqual({ count: 1, turn: 2 });
  });

  it.each(['Sorry?', 'Pardon?', 'Huh?', 'Come again?', "Sorry, I didn't catch that.", 'Can you repeat that?'])('takes "%s" the same way', (text) => {
    const asked = run(fresh(), [{ kind: 'state' }, 1], [{ kind: 'state' }, 2]).context;
    expect(tries(run(asked, [{ kind: 'caller_speech', text }, 2]).context)).toBe(1);
  });

  it.each(['A tow.', 'What did I just tell you?', 'Sorry.', 'What do you guys do?'])('counts the try as usual after "%s"', (text) => {
    const asked = run(fresh(), [{ kind: 'state' }, 1], [{ kind: 'state' }, 2]).context;
    expect(tries(run(asked, [{ kind: 'caller_speech', text }, 2]).context)).toBe(2);
  });

  it('leaves the question asked after two "What?"s, and lets no more than two go uncounted', () => {
    let ctx = run(fresh(), [{ kind: 'state' }, 1]).context;
    for (const turn of [2, 3]) ctx = run(ctx, [{ kind: 'state' }, turn], [what, turn]).context;
    const fourth = run(ctx, [{ kind: 'state' }, 4]);
    expect(tries(fourth.context)).toBe(2);
    expect(state(fourth.last).nextAction).toBe('ASK_SERVICE_TYPE');
    // A third is counted.
    expect(tries(run(fourth.context, [what, 4]).context)).toBe(2);
  });

  it('takes nothing back for a question two turns old, or with nothing counted before this turn', () => {
    // Put on turn 1, and nothing since: a "What?" on turn 3 is about something else.
    expect(tries(run(fresh(), [{ kind: 'state' }, 1], [what, 3]).context)).toBe(1);
    // Asked first on this very turn: nothing was put to the caller before it.
    expect(tries(run(fresh(), [{ kind: 'state' }, 1], [what, 1]).context)).toBe(1);
  });
});

describe('the year of the vehicle', () => {
  // Real call 42eea36e: "I'm driving a Civic", and the year was never asked for.
  const HERE: IntakeOperation = { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street' } };
  const A_CIVIC: IntakeOperation = { kind: 'update', slots: { vehicleMake: 'Honda', vehicleModel: 'Civic' } };
  const WONT_START: IntakeOperation = { kind: 'update', slots: { vehicleCondition: "won't start" } };
  const SARAH: IntakeOperation = { kind: 'update', slots: { customerName: 'Sarah' } };
  /** The call as far as its name: a detail a turn, and nothing said of the year. The name is asked on turn 3. */
  const beforeTheName = () => run(fresh(), [HERE, 1], [{ kind: 'state' }, 2], [A_CIVIC, 2], [{ kind: 'state' }, 3], [WONT_START, 3]);
  /** And as far as "What year is the Civic?", asked on turn 4, once the name is saved. */
  const askedTheYear = () => run(beforeTheName().context, [{ kind: 'state' }, 4], [SARAH, 4]);

  it('is saved from its own field, shown as saved, and logged', () => {
    const { context, last, effects } = run(fresh(), [HERE, 1], [{ ...A_CIVIC, vehicleYear: '2016' }, 2]);
    expect(context.vehicleYear).toBe('2016');
    expect(last.output.saved).toEqual({ vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleYear: '2016' });
    expect(state(last).vehicleYear).toBe('2016');
    expect(payloads(effects, CallEventType.FIELD_EXTRACTED)).toContainEqual({ field: 'vehicleYear', value: '2016' });
    expect(state(last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    // Said with the vehicle, it is not asked for: after the name comes the number.
    const named = run(context, [{ kind: 'state' }, 3], [WONT_START, 3], [{ kind: 'state' }, 4], [SARAH, 4]);
    expect(state(named.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
  });

  it.each([
    ['2016', '2016'],
    ['a 2016', '2016'],
    ['1998', '1998'],
    ["'08", '2008'],
    ['98', '1998'],
  ])('reads "%s" as %s', (sent, year) => {
    expect(run(fresh(), { ...A_CIVIC, vehicleYear: sent }).context.vehicleYear).toBe(year);
  });

  it.each(['not sure', "I don't know", '2016 or 2017', 'twenty sixteen', '3', 'about 10 years old'])('saves nothing for "%s", and refuses nothing', (sent) => {
    const { context, last } = run(fresh(), { ...A_CIVIC, vehicleYear: sent });
    expect(context.vehicleYear).toBeUndefined();
    expect(last.output.rejected).toEqual([]);
  });

  describe('the name, from the caller\'s own answer, when nobody saved it', () => {
    // Simulated calls: "My name is Ali." was followed by "What year is the
    // Corolla?" before the save, the caller hung up, and the towing team got a
    // callback with the name missing instead of a lead.
    const ended = (ctx: ConversationContext) => run(ctx, { kind: 'end', reason: 'caller hung up' });

    it('is kept from a line said on the turn after the name question, and saved if the call ends without one', () => {
      // The name is asked on turn 3; the caller answers on turn 4, and the turn's own plan is put first.
      const asked = run(beforeTheName().context, [{ kind: 'state' }, 4]).context;
      expect(asked.answering).toEqual({ action: 'ASK_CUSTOMER_NAME', turn: 3 });
      const heard = run(asked, [{ kind: 'caller_speech', text: 'My name is Ali.' }, 4]).context;
      // Not saved while the call goes on: the model's save is the one that counts.
      expect(heard.values.customerName).toBeUndefined();
      expect(heard.heardName).toEqual({ name: 'Ali', said: 'My name is Ali.' });
      const { context, effects } = ended(heard);
      expect(context.values.customerName).toBe('Ali');
      expect(context.fieldSources?.customerName).toBe('stated');
      expect(payloads(effects, CallEventType.FIELD_EXTRACTED)).toContainEqual(expect.objectContaining({ field: 'customerName', value: 'Ali' }));
      // Also when the line is in before the turn's plan is put.
      expect(ended(run(beforeTheName().context, [{ kind: 'caller_speech', text: 'Michael.' }, 4]).context).context.values.customerName).toBe('Michael');
    });

    it.each(["It's a Honda City.", 'Yes.', 'Hold on.', 'Who is this?', 'my name is ali'])('keeps nothing from "%s"', (text) => {
      const asked = run(beforeTheName().context, [{ kind: 'state' }, 4]).context;
      expect(ended(run(asked, [{ kind: 'caller_speech', text }, 4]).context).context.values.customerName).toBeUndefined();
    });

    it('keeps nothing on a turn that answered another question, and never replaces a name the model saved', () => {
      // "Honda City." in answer to the vehicle question, on turn 2.
      const vehicle = run(fresh(), [HERE, 1], [{ kind: 'state' }, 2]).context;
      expect(run(vehicle, [{ kind: 'caller_speech', text: 'Honda City.' }, 2]).context.heardName).toBeUndefined();
      // Two turns after the name question.
      expect(run(beforeTheName().context, [{ kind: 'caller_speech', text: 'Michael.' }, 5]).context.heardName).toBeUndefined();
      // Heard first, then saved by the model: the model's stands.
      const heard = run(beforeTheName().context, [{ kind: 'state' }, 4], [{ kind: 'caller_speech', text: 'Michael.' }, 4]).context;
      expect(ended(run(heard, [SARAH, 4]).context).context.values.customerName).toBe('Sarah');
    });

    it('keeps a name the caller spelled out as the name, and nothing from "It\'s travel." (579edadd)', () => {
      const asked = run(beforeTheName().context, [{ kind: 'state' }, 4]).context;
      expect(run(asked, [{ kind: 'caller_speech', text: 'T-R-E-V-O-R.' }, 4]).context.heardName).toEqual({ name: 'Trevor', said: 'T-R-E-V-O-R.' });
      // Taken for a bare name, "It's" was the name.
      expect(run(asked, [{ kind: 'caller_speech', text: "It's travel." }, 4]).context.heardName).toBeUndefined();
    });
  });

  describe('the answer to the name question, saved as something else (579edadd)', () => {
    // "It's Trevor" was transcribed "It's travel.", the model saved the words
    // as a note, and the note went to the towing team.
    const asked = () => run(beforeTheName().context, [{ kind: 'state' }, 4]).context;
    const saves = (ctx: ConversationContext, slots: Record<string, unknown>, callerTurn = 4) =>
      applyIntake(ctx, { kind: 'update', slots }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn });

    it('keeps no short note saved from it, and tells the model to save it as the name', () => {
      const saved = saves(asked(), { additionalNotes: "It's travel." });
      expect(saved.context.values.additionalNotes).toBeUndefined();
      expect(saved.output).toEqual(
        expect.objectContaining({ rejected: [expect.objectContaining({ field: 'additionalNotes', reason: expect.stringContaining('Save it as customerName') })] }),
      );
    });

    it('keeps a note on another turn, a longer one, and one saved with the name', () => {
      // Two turns after the name question.
      expect(saves(asked(), { additionalNotes: 'Gate code 4411' }, 6).context.values.additionalNotes).toBe('Gate code 4411');
      expect(saves(asked(), { additionalNotes: 'Please tell the driver to call my wife when he is close' }).context.values.additionalNotes).toBe(
        'Please tell the driver to call my wife when he is close',
      );
      const both = saves(asked(), { customerName: 'Trevor', additionalNotes: 'Gate code 4411' }).context.values;
      expect(both).toEqual(expect.objectContaining({ customerName: 'Trevor', additionalNotes: 'Gate code 4411' }));
    });

    it('saves a name the model wrote as spelled as the name it spells', () => {
      expect(saves(asked(), { customerName: 'T-R-E-V-O-R' }).context.values.customerName).toBe('Trevor');
      expect(saves(asked(), { customerName: 'Trevor' }).context.values.customerName).toBe('Trevor');
    });
  });

  it('is not asked straight after the vehicle: what is wrong with it, whether it moves and the name come first', () => {
    // Asked there, it stood between the caller and their name, and a call cut short left no lead.
    const civic = run(fresh(), [HERE, 1], [{ kind: 'state' }, 2], [A_CIVIC, 2]);
    expect(state(civic.last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(state(beforeTheName().last).nextAction).toBe('ASK_CUSTOMER_NAME');
    expect(beforeTheName().context.asked?.ASK_VEHICLE_YEAR).toBeUndefined();
  });

  it('is asked once, as its own question, after the name and before the callback number', () => {
    const asked = askedTheYear();
    expect(state(asked.last).nextAction).toBe('ASK_VEHICLE_YEAR');
    // The car was named two turns ago: it is named again.
    expect(state(asked.last).ask).toContain('Say it like: "What year is the Civic?"');
    expect(state(asked.last).doNotAsk).toContain('callback_number');
    expect(asked.context.asked?.ASK_VEHICLE_YEAR).toEqual({ count: 1, turn: 4 });
    // The name was asked and answered: its count is not taken back for the year that follows it.
    expect(asked.context.asked?.ASK_CUSTOMER_NAME).toEqual({ count: 2, turn: 4 });
    // A lead needs nothing more: the year is not one of the details it waits for.
    expect(state(asked.last).missing).toEqual(['customerPhone']);
  });

  it('is never asked a second time: "I don\'t know", or no answer at all, and the number is next', () => {
    let { context } = askedTheYear();
    // The caller has spoken since: the plan is the number, whether or not anything is saved for the year.
    const actions: string[] = [];
    for (const turn of [5, 6, 7]) {
      const opened = run(context, [{ kind: 'state' }, turn], [{ kind: 'update', slots: {} }, turn]);
      actions.push(state(opened.last).nextAction);
      context = opened.context;
    }
    // The number is asked about twice, and then stands unconfirmed: the read-back is next. The year never comes back.
    expect(actions).toEqual(['CONFIRM_CALLBACK_NUMBER', 'CONFIRM_CALLBACK_NUMBER', 'CONFIRM_DETAILS']);
    expect(actions).not.toContain('ASK_VEHICLE_YEAR');
    expect(context.asked?.ASK_VEHICLE_YEAR).toEqual({ count: 1, turn: 4 });
    expect(context.vehicleYear).toBeUndefined();
  });

  it('names no question to follow it, and a yes said with the year does not confirm the number', () => {
    const asked = askedTheYear();
    expect(state(asked.last)).not.toHaveProperty('ifAnswered');
    // Turn 5 opens with the number question, which the caller has not heard: "Yes, a 2016." answers the year.
    const answer = run(asked.context, [{ kind: 'state' }, 5], [{ kind: 'update', slots: {}, vehicleYear: '2016', callerIdConfirmed: true }, 5]);
    expect(state(answer.last)).not.toHaveProperty('ifAnswered');
    expect(answer.context.vehicleYear).toBe('2016');
    expect(answer.context.phoneConfirmed).toBe(false);
    expect(state(answer.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    expect(state(answer.last).ask).toContain('Say it like: "Is this the best number to reach you on?"');
    // Turn 6: the yes to the number.
    const yes = run(answer.context, [{ kind: 'state' }, 6], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 6]);
    expect(yes.context.phoneConfirmed).toBe(true);
    expect(state(yes.last).nextAction).toBe('CONFIRM_DETAILS');
    expect(state(yes.last).readBack).toContainEqual({ label: 'Vehicle year', value: '2016' });
  });

  it("is taken from the caller's own answer, when the model saves nothing for it", () => {
    const { context } = askedTheYear();
    const heard = run(context, [{ kind: 'caller_speech', text: "It's a 2016." }, 5]);
    expect(heard.context.vehicleYear).toBe('2016');
    expect(payloads(heard.effects, CallEventType.FIELD_EXTRACTED)).toContainEqual(expect.objectContaining({ field: 'vehicleYear', value: '2016', source: expect.stringContaining("It's a 2016.") }));

    // The model then sends it too: it was a detail, and is not called nothing new.
    const sent = run(heard.context, [{ kind: 'update', slots: {}, vehicleYear: '2016' }, 5]);
    expect(sent.last.output.saved).toEqual({ vehicleYear: '2016' });
    expect(sent.last.output).not.toHaveProperty('note');
  });

  it.each([
    ['two years', '2016 or 2017, not sure', 5],
    ['a number beside it', "I'm at 2016 Holloway Street, unit 4", 5],
    ['a house number', "Oh, and I'm actually at 2016 Holloway Street.", 5],
    ['no year at all', "I don't know.", 5],
    ['a year said two turns later', "It's a 2016.", 6],
  ])("is not taken from the caller's words with %s", (_name, text, turn) => {
    const { context } = askedTheYear();
    expect(run(context, [{ kind: 'caller_speech', text }, turn]).context.vehicleYear).toBeUndefined();
  });

  it("is not taken from the caller's words when it was never asked for", () => {
    const { context } = run(fresh(), [HERE, 1], [{ kind: 'caller_speech', text: 'I have been at 2016 since noon.' }, 2]);
    expect(context.vehicleYear).toBeUndefined();
  });

  it('is asked again when the caller never heard the question', () => {
    const { context } = askedTheYear();
    // The gateway: the reply was stopped before the question was heard.
    const back = applyIntake(context, { kind: 'ask_unheard', action: 'ASK_VEHICLE_YEAR' }, CONFIG, { callerTurn: 4 }).context;
    expect(back.asked?.ASK_VEHICLE_YEAR).toBeUndefined();
    expect(state(run(back, [{ kind: 'state' }, 5]).last).nextAction).toBe('ASK_VEHICLE_YEAR');
  });

  it('is with the vehicle in the read-back, and a line of the lead\'s notes', () => {
    const confirmed = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    expect(state(confirmed.last).nextAction).toBe('CONFIRM_DETAILS');
    const lines = state(confirmed.last).readBack!;
    const at = lines.findIndex((line) => line.label === 'Vehicle year');
    expect(lines.slice(at, at + 2)).toEqual([
      { label: 'Vehicle year', value: '2019' },
      { label: 'Vehicle', value: 'Freightliner Cascadia (Semi Truck)' },
    ]);
    expect(buildLeadNotes(confirmed.context)).toContain('Vehicle year: 2019.');
  });

  it('makes a read-back already given stale when it changes', () => {
    const readBack = run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]);
    const changed = run(readBack.context, [{ kind: 'update', slots: {}, vehicleYear: '2021' }, 3], [{ kind: 'complete', callerConfirmed: true }, 3]);
    expect(changed.context.vehicleYear).toBe('2021');
    expect(payloads(changed.effects, CallEventType.FIELD_CORRECTED)).toContainEqual({ field: 'vehicleYear', from: '2019', to: '2021' });
    expect(has(changed.effects, 'CREATE_LEAD')).toBe(false);
    expect(state(changed.last).nextAction).toBe('CONFIRM_DETAILS');
    expect(state(changed.last).readBack).toContainEqual({ label: 'Vehicle year', value: '2021' });
    // The same year sent again changes nothing.
    const same = run(readBack.context, [{ kind: 'update', slots: {}, vehicleYear: '2019' }, 3]);
    expect(same.context.fieldVersion).toBe(readBack.context.fieldVersion);
  });
});

describe('the make and model of a vehicle the caller gave only the kind of', () => {
  const A_PICKUP_ONLY: IntakeOperation = { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleType: 'pickup' } };

  it('are asked for once, and the call moves on as before if they are not given', () => {
    const asked = run(fresh(), [A_PICKUP_ONLY, 1]);
    expect(state(asked.last).nextAction).toBe('ASK_VEHICLE_DETAIL');
    expect(state(asked.last).ask).toContain('Say it like: "What\'s the make and model of the pickup?"');
    // "I don't know": nothing is saved, and the next question is what is wrong with it. No year of a vehicle with no name.
    const actions = [2, 3, 4].map((turn) => state(run(asked.context, [{ kind: 'state' }, turn]).last).nextAction);
    expect(actions).toEqual(['ASK_VEHICLE_CONDITION', 'ASK_VEHICLE_CONDITION', 'ASK_VEHICLE_CONDITION']);
    expect(state(asked.last).missing).not.toContain('vehicle');
  });

  it('are asked in other words of a caller who has just heard "What\'s the make and model?"', () => {
    const { last } = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street' } }, 1], [{ kind: 'state' }, 2], [
      { kind: 'update', slots: { vehicleType: 'pickup' } },
      2,
    ]);
    expect(state(last).nextAction).toBe('ASK_VEHICLE_DETAIL');
    expect(state(last).ask).toContain('Say it like: "Do you know the make and model?"');
  });

  it('are followed, when they are given, by the question the turn opened with: the year waits for the name', () => {
    const asked = run(fresh(), [A_PICKUP_ONLY, 1]);
    // The turn opens with the next question, since the one asked once has been put...
    const opened = run(asked.context, [{ kind: 'state' }, 2]);
    expect(state(opened.last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    // ...with nothing named to follow it: the caller is answering the question before it.
    expect(state(opened.last)).not.toHaveProperty('ifAnswered');
    // They give the make and model. What is wrong with it is asked, as it would have been.
    const given = run(opened.context, [{ kind: 'update', slots: { vehicleMake: 'Ford', vehicleModel: 'F-150' } }, 2]);
    expect(state(given.last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(state(given.last).ask).toBe('Ask what\'s wrong with the vehicle: what happened to it, in their words. Say it like: "What\'s wrong with it?"');
    expect(given.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 1, turn: 2 });
    expect(given.context.asked?.ASK_VEHICLE_YEAR).toBeUndefined();
    // The year comes once the rest is saved, with the vehicle named.
    const named = run(given.context, [{ kind: 'state' }, 3], [{ kind: 'update', slots: { vehicleCondition: "won't start", customerName: 'Dana' } }, 3]);
    expect(state(named.last).nextAction).toBe('ASK_VEHICLE_YEAR');
    expect(state(named.last).ask).toContain('Say it like: "What year is the F-150?"');
  });
});

describe('the help the caller needs, from what they described', () => {
  const service = (text: string, kind: 'tow' | 'jump_start' | 'unclear', confidence: number, alternatives: Array<'tow' | 'jump_start'>): CallJudgments => ({
    service: { text, service: kind, confidence, alternatives },
  });

  it('saves the help the judge is sure of as inferred, and the caller\'s words as what is wrong', () => {
    const judgments = service("it's stuck, it's not moving", 'tow', 0.9, ['tow']);
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: "it's stuck, it's not moving" } }, CONFIG, { judgments });

    expect(saved.context.values.serviceType).toBe('tow');
    expect(saved.context.values.vehicleCondition).toBe("it's stuck, it's not moving");
    expect(saved.context.fieldSources?.serviceType).toBe('inferred');
    expect(state(saved).nextAction).toBe('ASK_LOCATION');
  });

  it('offers the two likeliest kinds of help when the judge cannot tell, instead of asking what they need again', () => {
    // The real call: "won't start" on a highway went onto the lead as the service.
    const judgments = service("won't start", 'jump_start', 0.5, ['jump_start', 'tow']);
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: "won't start" } }, CONFIG, { judgments });

    expect(saved.context.values.serviceType).toBeUndefined();
    expect(saved.context.values.vehicleCondition).toBe("won't start");
    expect(saved.output.rejected).toEqual([expect.objectContaining({ field: 'serviceType' })]);
    expect(state(saved).nextAction).toBe('ASK_SERVICE_TYPE');
    expect(state(saved).ask).toContain('ask whether they need a jump start or a tow');
    expect(state(saved).ask).toContain('"won\'t start"');
  });

  it('keeps the caller\'s own words when they name the help', () => {
    const judgments = service('a tow', 'tow', 0.99, ['tow']);
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'a tow' } }, CONFIG, { judgments });
    expect(saved.context.values.serviceType).toBe('a tow');
    expect(saved.context.fieldSources?.serviceType).toBe('stated');
  });

  describe('a kind of help the model filled in itself', () => {
    /** The caller's line on turn 3, as the judge read it, then the model's save with the help marked as its own guess. */
    const guessed = (text: string, judged: CallJudgments['service'], slots: Record<string, unknown> = {}, turn = 3) => {
      const heard = applyIntake(
        fresh(),
        { kind: 'judgment', text, judgments: { move: { text, callerTurn: -1, move: 'request', confidence: 0.99 }, ...(judged ? { service: judged } : {}) } },
        CONFIG,
        { callerTurn: 3 },
      );
      return applyIntake(heard.context, { kind: 'update', slots: { serviceType: 'tow', ...slots }, inferred: ['serviceType'] }, CONFIG, { callerTurn: turn });
    };

    it('is refused when nothing the caller said is behind it', () => {
      // The real call 09ba2f2a: "I don't have a car." went onto the call as a tow.
      const text = "I don't have a car.";
      const saved = guessed(text, { text, service: 'unclear', confidence: 1, alternatives: [] });

      expect(saved.context.values.serviceType).toBeUndefined();
      expect(saved.output.rejected).toEqual([expect.objectContaining({ field: 'serviceType', reason: expect.stringContaining(text) })]);
      expect(state(saved).nextAction).toBe('ASK_SERVICE_TYPE');
      // The same with no judge to read the line: the words themselves name no help and no problem.
      expect(guessed(text, undefined).context.values.serviceType).toBeUndefined();
    });

    it('is kept when their words name a kind of help or a problem, or the judge read one', () => {
      for (const text of ['Can you tow me?', "It's not moving.", 'My car died on me.', 'I had a blowout.']) {
        expect(guessed(text, undefined).context.values.serviceType, text).toBe('tow');
      }
      const text = 'It just sits there and clicks.';
      expect(guessed(text, { text, service: 'jump_start', confidence: 0.6, alternatives: ['jump_start', 'tow'] }).context.values.serviceType).toBe('tow');
    });

    it('is kept when what is wrong is saved, or sent with it, and when their words on this turn are not known', () => {
      const text = "I'm on Main Street.";
      expect(guessed(text, undefined, { vehicleCondition: 'broke down' }).context.values.serviceType).toBe('tow');
      expect(guessed(text, undefined, { vehicleMovable: false }).context.values.serviceType).toBe('tow');
      // The line judged was an earlier turn's: this turn's has not been transcribed yet.
      expect(guessed("I don't have a car.", undefined, {}, 4).context.values.serviceType).toBe('tow');
    });

    it('is not questioned when the model did not mark it a guess', () => {
      const text = "I'm on Main Street.";
      const heard = applyIntake(fresh(), { kind: 'judgment', text, judgments: { move: { text, callerTurn: -1, move: 'request', confidence: 0.99 } } }, CONFIG, { callerTurn: 3 });
      const saved = applyIntake(heard.context, { kind: 'update', slots: { serviceType: 'tow' } }, CONFIG, { callerTurn: 3 });
      expect(saved.context.values.serviceType).toBe('tow');
    });

    it('is refused for a caller who says they have no vehicle, marked a guess or not, with the remark sent as what is wrong', () => {
      // The real call a0b7d66e: {"serviceType":"tow","vehicleCondition":"caller doesn't have a car"}, nothing
      // marked as a guess, and the read-back said "the problem is caller doesn't have a car".
      const text = "I don't have a car.";
      const heard = applyIntake(fresh(), { kind: 'judgment', text, judgments: { move: { text, callerTurn: -1, move: 'request', confidence: 0.99 } } }, CONFIG, { callerTurn: 3 });
      const saved = applyIntake(heard.context, { kind: 'update', slots: { serviceType: 'tow', vehicleCondition: "caller doesn't have a car" } }, CONFIG, { callerTurn: 3 });

      expect(saved.context.values.serviceType).toBeUndefined();
      expect(saved.context.values.vehicleCondition).toBeUndefined();
      expect(saved.output.rejected).toEqual([
        expect.objectContaining({ field: 'vehicleCondition', reason: expect.stringContaining('is about the caller, not what is wrong with a vehicle') }),
        expect.objectContaining({ field: 'serviceType', reason: expect.stringContaining(text) }),
      ]);
      expect(state(saved).nextAction).toBe('ASK_SERVICE_TYPE');
    });

    it('is refused from the words the gateway has, when the save comes before the judge has read the line', () => {
      // With the live transcriber the reply is asked for as the turn ends, and its save can beat the judge.
      const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'tow' } }, CONFIG, { callerTurn: 3, callerSaid: "I don't have a car." });
      expect(saved.context.values.serviceType).toBeUndefined();
      // Their words name a kind of help: kept, as before.
      const kept = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'tow' }, inferred: ['serviceType'] }, CONFIG, { callerTurn: 3, callerSaid: 'Can you tow me?' });
      expect(kept.context.values.serviceType).toBe('tow');
    });

    it('keeps what is wrong with the vehicle when it is a problem, however the model worded it', () => {
      for (const condition of ['caller ran out of gas', "they said it won't start", 'no car keys, locked out', 'broke down']) {
        const saved = applyIntake(fresh(), { kind: 'update', slots: { vehicleCondition: condition } }, CONFIG, { callerTurn: 3 });
        expect(saved.context.values.vehicleCondition, condition).toBe(condition);
      }
      for (const condition of ["caller doesn't have a car", 'no vehicle', 'caller is just chatting', 'customer has no car']) {
        const saved = applyIntake(fresh(), { kind: 'update', slots: { vehicleCondition: condition } }, CONFIG, { callerTurn: 3 });
        expect(saved.context.values.vehicleCondition, condition).toBeUndefined();
      }
    });
  });

  it('saves no location from a line about the vehicle, and the place alone from "I\'m in the highway", which is asked about (real call 151e1a32, turns 7 and 9)', () => {
    const withTow = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'tow' } }, CONFIG, { callerTurn: 1 }).context;
    const stuck = applyIntake(withTow, { kind: 'update', slots: { location: 'my car is stuck', vehicleMovable: false } }, CONFIG, { callerTurn: 2, callerSaid: 'My car is stuck.' });
    expect(stuck.context.values.location).toBeUndefined();
    expect(stuck.context.values.vehicleMovable).toBe(false);
    expect(stuck.output.rejected).toEqual([expect.objectContaining({ field: 'location', reason: expect.stringContaining('says nothing of where they are') })]);
    expect(state(stuck).nextAction).toBe('ASK_LOCATION');
    expect(stuck.context.locationDetailAttempts ?? 0).toBe(0);

    const highway = applyIntake(stuck.context, { kind: 'update', slots: { location: "I'm in the highway" } }, CONFIG, { callerTurn: 3, callerSaid: "I'm in the highway." });
    expect(highway.context.values.location).toBe('the highway');
    // Someone on a highway is told what to do first, as on the call; the place is still vague, with both its tries left.
    expect(state(highway).nextAction).toBe('HANDLE_SAFETY');
    expect(assessLocation(highway.context).status).toBe('partial');
    expect(highway.context.locationDetailAttempts ?? 0).toBe(0);
  });

  it('reads no vehicle from a complaint, and a vehicle from an answer with a question after it (real call f2024525, turn 11)', () => {
    const asked = { ...fresh(), lastPut: { action: 'ASK_VEHICLE', turn: 10 } };
    const complaint = applyIntake(asked, { kind: 'caller_speech', text: "Yeah, but you don't even know what car I have, what's wrong with it or anything." }, CONFIG, { callerTurn: 11 });
    expect(complaint.context.values.vehicleType).toBeUndefined();
    const both = applyIntake(asked, { kind: 'caller_speech', text: "It's an SUV. Why do you need it?" }, CONFIG, { callerTurn: 11 });
    expect(both.context.values.vehicleType).toBe('SUV');
    expect(applyIntake(asked, { kind: 'caller_speech', text: "It's a car." }, CONFIG, { callerTurn: 11 }).context.values.vehicleType).toBe('car');
  });

  describe("a value sent as the caller's words, held to what they said on the call", () => {
    /** The context after the caller has said each of `lines`, a turn each. */
    const after = (...lines: string[]) =>
      lines.reduce((ctx, text, i) => applyIntake(ctx, { kind: 'caller_speech', text }, CONFIG, { callerTurn: i + 1 }).context, fresh());
    const update = (ctx: ReturnType<typeof fresh>, slots: Record<string, unknown>, options: Record<string, unknown>) =>
      applyIntake(ctx, { kind: 'update', slots }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', ...options });

    it('saves no tow from "Oh" (real call 151e1a32, turn 6)', () => {
      const saved = update(after('Hello', 'Okay', "How's it going?", 'The'), { serviceType: 'tow' }, { callerTurn: 6, callerSaid: 'Oh' });
      expect(saved.context.values.serviceType).toBeUndefined();
      expect(saved.output.rejected).toEqual([expect.objectContaining({ field: 'serviceType', reason: expect.stringContaining('Nothing the caller has said on this call has "tow"') })]);
      expect(state(saved).nextAction).toBe('ASK_SERVICE_TYPE');
    });

    it('saves no tow from "Thank you" (real call 6cbdb924, turn 1)', () => {
      const saved = update(fresh(), { serviceType: 'tow' }, { callerTurn: 1, callerSaid: 'Thank you' });
      expect(saved.context.values.serviceType).toBeUndefined();
    });

    it('saves no tow on a turn with no words, by the turns before it (real call f2024525, turn 4)', () => {
      const before = after('Thanks.', 'How are you doing?', 'How is your day going?');
      expect(update(before, { serviceType: 'tow' }, { callerTurn: 4, callerSaidNothing: true }).context.values.serviceType).toBeUndefined();
      // Their words not known yet: nothing to hold it to, and it is kept as sent.
      expect(update(before, { serviceType: 'tow' }, { callerTurn: 4 }).context.values.serviceType).toBe('tow');
    });

    it('keeps what their words bear out, on this turn or an earlier one', () => {
      expect(update(fresh(), { serviceType: 'tow' }, { callerTurn: 1, callerSaid: 'My car is stuck.' }).context.values.serviceType).toBe('tow');
      expect(update(after('I need a tow.'), { serviceType: 'tow' }, { callerTurn: 2, callerSaid: 'Hello?' }).context.values.serviceType).toBe('tow');
      expect(update(fresh(), { location: '3114 Holloway Street' }, { callerTurn: 1, callerSaid: "I'm at thirty-one fourteen Holloway St." }).context.values.location).toContain('3114 Holloway');
      expect(update(fresh(), { location: '3114 Holloway Street' }, { callerTurn: 1, callerSaid: "I'm at 3114 Holloway St." }).context.values.location).toContain('3114 Holloway');
      expect(update(fresh(), { vehicleCondition: 'will not start' }, { callerTurn: 1, callerSaid: "It won't start." }).context.values.vehicleCondition).toBe('will not start');
    });

    it('refuses a house number nobody said', () => {
      const saved = update(fresh(), { location: '5532 Main Street' }, { callerTurn: 1, callerSaid: "I'm on Main Street." });
      expect(saved.context.values.location).toBeUndefined();
    });

    it('keeps a name the transcripts do not have as not clearly heard, on the turn that answers the name question', () => {
      const asked = { ...after('I need a tow.'), lastPut: { action: 'ASK_CUSTOMER_NAME', turn: 1 } };
      // Real call 579edadd: Trevor, written "It's travel."
      const heard = update(asked, { customerName: 'Trevor' }, { callerTurn: 2, callerSaid: "It's travel." });
      expect(heard.context.values.customerName).toBe('Trevor');
      expect(heard.context.fieldSources?.customerName).toBe('unsure');
      // Sent on a turn that answers some other question, it is refused.
      const elsewhere = update({ ...asked, lastPut: { action: 'ASK_LOCATION', turn: 1 } }, { customerName: 'Trevor' }, { callerTurn: 2, callerSaid: 'Thank you' });
      expect(elsewhere.context.values.customerName).toBeUndefined();
      // Spelled out, it is borne out.
      expect(update(asked, { customerName: 'Trevor' }, { callerTurn: 2, callerSaid: 'T-R-E-V-O-R' }).context.fieldSources?.customerName).toBe('stated');
    });
  });

  it('saves the help from a line the caller spoke, once the judge has read it, if none was saved', () => {
    const text = "It's stuck. It's not moving.";
    const heard = applyIntake(fresh(), { kind: 'caller_speech', text }, CONFIG, { callerTurn: 3 });
    expect(heard.plan.action).toBe('ASK_SERVICE_TYPE');

    const judged = applyIntake(heard.context, { kind: 'judgment', text, judgments: service(text, 'tow', 0.88, ['tow']) }, CONFIG, { callerTurn: 3 });
    expect(judged.context.values.serviceType).toBe('tow');
    expect(judged.context.fieldSources?.serviceType).toBe('inferred');
    expect(judged.plan.action).toBe('ASK_LOCATION');
    expect(logged(judged.effects, CallEventType.FIELD_EXTRACTED)).toBe(true);
  });

  it('does not overwrite help the caller has already asked for', () => {
    const asked = run(fresh(), { kind: 'update', slots: { serviceType: 'jump start' } }).context;
    const judged = applyIntake(asked, { kind: 'judgment', text: 'it is dead', judgments: service('it is dead', 'tow', 0.95, ['tow']) }, CONFIG);
    expect(judged.context.values.serviceType).toBe('jump start');
  });
});

describe('what is wrong with the vehicle', () => {
  // The calls of 13 November (ba50602f, fe228d39): "You also didn't ask me what was wrong with the car".
  const service = (text: string, kind: 'tow' | 'jump_start' | 'unclear', confidence: number, alternatives: Array<'tow' | 'jump_start'>): CallJudgments => ({
    service: { text, service: kind, confidence, alternatives },
  });
  const judge = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn = 1) =>
    applyIntake(ctx, { kind: 'judgment', text, judgments }, CONFIG, { callerTurn });

  it('is asked after the vehicle and before whether it moves, and counted as missing until then', () => {
    const { last } = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', ...A_PICKUP }, vehicleYear: ITS_YEAR }, 1]);
    expect(state(last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(state(last).ask).toContain('Say it like: "What\'s wrong with it?"');
    expect(state(last).missing).toEqual(['vehicleCondition', 'vehicleMovable', 'customerName', 'customerPhone']);
  });

  it('is saved from the line the judge read the help from, so it is not asked', () => {
    const text = 'Hi, it broke down.';
    const judged = judge(fresh(), text, service(text, 'tow', 0.88, ['tow']));

    expect(judged.context.values.serviceType).toBe('tow');
    expect(judged.context.values.vehicleCondition).toBe('it broke down');
    expect(judged.context.fieldSources?.vehicleCondition).toBe('stated');
    expect(payloads(judged.effects, CallEventType.FIELD_EXTRACTED)).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'vehicleCondition', source: `what is wrong, in the caller's words, from "${text}"` })]),
    );

    const later = run(judged.context, [{ kind: 'update', slots: { location: '123 Main Street', ...A_PICKUP }, vehicleYear: ITS_YEAR }, 2]);
    expect(state(later.last).nextAction).toBe('ASK_VEHICLE_MOVABLE');
  });

  it('is saved from that line when the judge could not tell which help, or the model saved the help first', () => {
    const unsure = judge(fresh(), "My car won't start.", service("My car won't start.", 'jump_start', 0.5, ['jump_start', 'tow']));
    expect(unsure.context.values.serviceType).toBeUndefined();
    expect(unsure.context.values.vehicleCondition).toBe("my car won't start");

    const helpFirst = run(fresh(), { kind: 'update', slots: { serviceType: 'tow' } }).context;
    const after = judge(helpFirst, 'My truck died on the highway.', service('My truck died on the highway.', 'tow', 0.9, ['tow']));
    expect(after.context.values.serviceType).toBe('tow');
    expect(after.context.values.vehicleCondition).toBe('my truck died');
  });

  it('is not taken from a request for help, which says nothing of what is wrong', () => {
    const judged = judge(fresh(), 'I need a tow.', service('I need a tow.', 'tow', 0.95, ['tow']));
    expect(judged.context.values.serviceType).toBe('tow');
    expect(judged.context.values.vehicleCondition).toBeUndefined();
  });

  it('never replaces what is wrong when it is already saved', () => {
    const saved = run(fresh(), { kind: 'update', slots: { vehicleCondition: 'overheated' } }).context;
    expect(judge(saved, "It's stuck.", service("It's stuck.", 'tow', 0.9, ['tow'])).context.values.vehicleCondition).toBe('overheated');
  });

  it('keeps the problem saved as the help as what is wrong, which answers the question', () => {
    const judgments = service("won't start", 'unclear', 0.4, ['jump_start', 'tow']);
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: "won't start", location: '123 Main Street', vehicleType: 'car' } }, CONFIG, { judgments });
    expect(saved.context.values.vehicleCondition).toBe("won't start");
    expect(state(saved).missing).not.toContain('vehicleCondition');
  });

  it('skips whether it moves when the answer says it cannot', () => {
    // Asked "what's wrong with it?", the caller says "it won't start": asking next whether it moves is not listening.
    const asked = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', ...A_PICKUP }, vehicleYear: ITS_YEAR }, 1]);
    expect(state(asked.last).nextAction).toBe('ASK_VEHICLE_CONDITION');

    const answered = run(asked.context, [{ kind: 'update', slots: { vehicleCondition: "it won't start" } }, 2]);
    expect(answered.context.values.vehicleMovable).toBe(false);
    expect(answered.context.fieldSources?.vehicleMovable).toBe('inferred');
    expect(state(answered.last).nextAction).toBe('ASK_CUSTOMER_NAME');
  });

  it.each([
    ['Hi, so my truck broke down on I-95.', 'my truck broke down'],
    ['I need a tow, my car died', 'my car died'],
    ["Yeah, I locked my keys in the car and I need someone", 'I locked my keys in the car'],
    ["I'm out of gas", "I'm out of gas"],
    ['It’s stuck. It’s not moving.', "it's stuck"],
    ['I need a tow.', undefined],
    // Whether it moves has its own question; what is wrong is still to ask.
    ["I need a tow. My pickup truck is at exit 42 on I-95 and it won't move.", undefined],
    ["It's not moving at all", undefined],
    ['Hello?', undefined],
    ['Can you send someone to 123 Main Street?', undefined],
  ])('takes "%s" as %j', (text, problem) => {
    expect(problemIn(text)).toBe(problem);
  });
});

describe('a judgment that arrives after the line', () => {
  const SPOKEN = 'Why do you keep cutting me off?';
  const complaint: CallJudgments = {
    move: { text: SPOKEN, callerTurn: -1, move: 'complaint', confidence: 0.9 },
    risk: { text: SPOKEN, danger: 0.02, hazard: 'none', hazardProbability: 0, urgent: 0.1 },
  };

  it('is not the caller speaking again: no turn is counted and nothing is issued', () => {
    const heard = applyIntake(fresh(), { kind: 'caller_speech', text: SPOKEN }, CONFIG, { callerTurn: 2 });
    const judged = applyIntake(heard.context, { kind: 'judgment', text: SPOKEN, judgments: complaint }, CONFIG, { callerTurn: 2 });

    expect(judged.context.turnCount).toBe(heard.context.turnCount);
    expect(judged.effects).toEqual([]);
    expect(judged.context.judgments?.move).toEqual({ text: SPOKEN, callerTurn: 2, move: 'complaint', confidence: 0.9 });
  });

  it('reminds the model of a complaint it talked past, and only of that', () => {
    // The real call: "Why do you keep cutting me off?" - "What kind of help do you need right now?"
    const heard = applyIntake(fresh(), { kind: 'judgment', text: SPOKEN, judgments: complaint }, CONFIG, { callerTurn: 2 }).context;
    const at = (ctx: ConversationContext, callerTurn: number) => state(applyIntake(ctx, { kind: 'state' }, CONFIG, { callerTurn })).callerSaid;
    expect(at(heard, 3)).toBeUndefined();

    const missed: CallJudgments = { reply: { text: SPOKEN, reply: 'What kind of help do you need right now?', answered: 0.03 } };
    const known = applyIntake(heard, { kind: 'judgment', text: SPOKEN, judgments: missed }, CONFIG, { callerTurn: 2 }).context;
    expect(at(known, 3)).toEqual({ kind: 'complaint', text: SPOKEN });

    const apologised: CallJudgments = { reply: { text: SPOKEN, reply: "Sorry about that. I'm listening.", answered: 0.96 } };
    const settled = applyIntake(heard, { kind: 'judgment', text: SPOKEN, judgments: apologised }, CONFIG, { callerTurn: 2 }).context;
    expect(at(settled, 3)).toBeUndefined();
  });

  it('keeps a complaint it talked past when a line that wants no answer comes after it', () => {
    // The real call: "So you don't want to talk to me, is that it?" talked past, then "I." said over the receptionist.
    const heard = applyIntake(fresh(), { kind: 'judgment', text: SPOKEN, judgments: complaint }, CONFIG, { callerTurn: 2 }).context;
    const missed: CallJudgments = { reply: { text: SPOKEN, reply: 'Can the vehicle still move?', answered: 0.36 } };
    const known = applyIntake(heard, { kind: 'judgment', text: SPOKEN, judgments: missed }, CONFIG, { callerTurn: 2 }).context;
    const fragment: CallJudgments = { move: { text: 'I.', callerTurn: -1, move: 'other', confidence: 0.95 } };
    const after = applyIntake(known, { kind: 'judgment', text: 'I.', judgments: fragment }, CONFIG, { callerTurn: 3 }).context;
    expect(state(applyIntake(after, { kind: 'state' }, CONFIG, { callerTurn: 4 })).callerSaid).toEqual({ kind: 'complaint', text: SPOKEN });

    // A new question does replace it.
    const asked: CallJudgments = { move: { text: 'How soon?', callerTurn: -1, move: 'question', confidence: 0.95 } };
    expect(applyIntake(known, { kind: 'judgment', text: 'How soon?', judgments: asked }, CONFIG, { callerTurn: 3 }).context.judgments?.move?.text).toBe('How soon?');
  });

  it('does not remind the model of a line with no English letters in it', () => {
    // The real calls: "그런데 못 먹어." and "어" from an English-speaking caller: the transcriber's guess at unclear audio.
    const garbled = '그런데 못 먹어?';
    const judgments: CallJudgments = {
      move: { text: garbled, callerTurn: -1, move: 'question', confidence: 0.85 },
      reply: { text: garbled, reply: 'Where is the vehicle?', answered: 0.05 },
    };
    const heard = applyIntake(fresh(), { kind: 'judgment', text: garbled, judgments }, CONFIG, { callerTurn: 2 }).context;
    expect(state(applyIntake(heard, { kind: 'state' }, CONFIG, { callerTurn: 3 })).callerSaid).toBeUndefined();
  });

  it('ignores a judgment of a reply to some other line', () => {
    const heard = applyIntake(fresh(), { kind: 'judgment', text: SPOKEN, judgments: complaint }, CONFIG, { callerTurn: 2 }).context;
    const other: CallJudgments = { reply: { text: 'How soon?', reply: 'Where is the vehicle?', answered: 0.02 } };
    const after = applyIntake(heard, { kind: 'judgment', text: 'How soon?', judgments: other }, CONFIG, { callerTurn: 2 }).context;
    expect(after.judgments?.move?.answered).toBeUndefined();
  });

  it('says nothing of a line that was an answer, or that the judge was unsure of', () => {
    const answer: CallJudgments = { move: { text: 'It is a Honda', callerTurn: -1, move: 'request', confidence: 0.95 } };
    const unsure: CallJudgments = { move: { text: 'hmm why', callerTurn: -1, move: 'complaint', confidence: 0.4 } };
    for (const judgments of [answer, unsure]) {
      const heard = applyIntake(fresh(), { kind: 'judgment', text: judgments.move!.text, judgments }, CONFIG, { callerTurn: 2 }).context;
      expect(state(applyIntake(heard, { kind: 'state' }, CONFIG, { callerTurn: 2 })).callerSaid).toBeUndefined();
    }
  });

  it('gives safety advice as soon as the judgment of a line says there is danger', () => {
    const text = 'my car rolled into the ditch and my leg is stuck';
    const heard = applyIntake(fresh(), { kind: 'caller_speech', text }, CONFIG, { callerTurn: 1 });
    expect(heard.plan.action).not.toBe('HANDLE_SAFETY');

    const judgments: CallJudgments = { risk: { text, danger: 0.95, hazard: 'injury', hazardProbability: 0.5, urgent: 0.7 } };
    const judged = applyIntake(heard.context, { kind: 'judgment', text, judgments }, CONFIG, { callerTurn: 1, emergencyNumber: '911' });
    expect(judged.plan.action).toBe('HANDLE_SAFETY');
  });
});

describe('applyIntake with judgments from Jev', () => {
  it('judges the location that will actually be saved', () => {
    const onRoad = { ...fresh(), values: { ...fresh().values, location: 'I-95' } };
    expect(previewLocation(onRoad, { kind: 'update', slots: { location: 'exit 42' } })).toBe('I-95, exit 42');
    expect(previewLocation(fresh(), { kind: 'update', slots: { location: '  Liberty Market ' } })).toBe('Liberty Market');
    expect(previewLocation(fresh(), { kind: 'update', slots: { customerName: 'Mike' } })).toBeUndefined();
  });

  it('asks where exactly when Jev finds a saved location too vague, on this turn and the next', () => {
    // "Liberty Market" passes the rules; here Jev heard a misheard name.
    const judgments: CallJudgments = { location: { text: 'Liberty Market', status: 'partial', confidence: 0.9, probabilities: {} } };
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'towing', location: 'Liberty Market' } }, CONFIG, { judgments });

    expect(saved.plan.action).toBe('ASK_LOCATION_DETAIL');
    expect(saved.context.judgments?.location?.text).toBe('Liberty Market');
    expect(state(saved).locationStatus).toBe('partial');
    // The judgment is kept, so the per-turn state request decides the same way without asking Jev again.
    expect(applyIntake(saved.context, { kind: 'state' }, CONFIG).plan.action).toBe('ASK_LOCATION_DETAIL');
  });

  it('moves on when Jev finds a location the rules would have questioned', () => {
    // A street without a number: the rules ask for more; Jev knows it is a short lane.
    const judgments: CallJudgments = { location: { text: 'Mill Lane', status: 'complete', confidence: 0.85, probabilities: {} } };
    const saved = applyIntake(fresh(), { kind: 'update', slots: { serviceType: 'towing', location: 'Mill Lane' } }, CONFIG, { judgments });
    expect(saved.plan.action).toBe('ASK_VEHICLE');
    expect(state(saved).locationStatus).toBe('complete');
  });

  it('gives safety advice first when Jev hears danger the rules did not', () => {
    const text = 'my car rolled into the ditch and my leg is stuck';
    const judgments: CallJudgments = { risk: { text, danger: 0.9, hazard: 'injury', hazardProbability: 0.6, urgent: null } };
    const heard = applyIntake(fresh(), { kind: 'caller_speech', text }, CONFIG, { judgments, emergencyNumber: '911' });

    expect(heard.plan.action).toBe('HANDLE_SAFETY');
    expect(heard.plan.ask).toContain('a possible injury');
    expect(heard.plan.ask).toContain('911');
  });
});

describe("confirmations judged from the caller's words", () => {
  const said = (text: string, confirms: number, corrects: number): CallJudgments => ({
    confirmation: { text, callerTurn: -1, confirms, corrects },
  });
  /** The read-back has been issued on turn 2; the caller answers on turn 3. */
  const readBackIssued = () => run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;
  const heard = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn: number) =>
    applyIntake(ctx, { kind: 'caller_speech', text }, CONFIG, { callerTurn, judgments }).context;
  const complete = (ctx: ConversationContext, callerTurn: number) =>
    applyIntake(ctx, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn });

  it('refuses to complete when the caller\'s latest words were not a yes', () => {
    const ctx = heard(readBackIssued(), 'Hello? Are you there?', said('Hello? Are you there?', 0.05, 0.02), 3);
    const done = complete(ctx, 3);

    expect(done.ended).toBe(false);
    expect(done.output.needsConfirmation).toBe(true);
    expect(done.output.reason).toContain('"Hello? Are you there?"');
    expect(done.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(false);
  });

  it('tells the model to save a correction before confirming', () => {
    const ctx = heard(readBackIssued(), "No wait, it's a Ford.", said("No wait, it's a Ford.", 0.1, 0.92), 3);
    expect(complete(ctx, 3).output.reason).toContain('correcting');
  });

  it('completes when the caller said yes', () => {
    const ctx = heard(readBackIssued(), "Yep, that's it.", said("Yep, that's it.", 0.95, 0.03), 3);
    const done = complete(ctx, 3);
    expect(done.ended).toBe(true);
    expect(done.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(true);
  });

  it('does not hold an earlier line against a later turn whose words have not arrived', () => {
    // Transcripts lag: the "yes" on turn 4 may reach the backend after the model acts on it.
    const ctx = heard(readBackIssued(), 'Hello?', said('Hello?', 0.05, 0.02), 3);
    expect(complete(ctx, 4).ended).toBe(true);
  });

  it('forgets the answer once the details are read back again', () => {
    const ctx = heard(readBackIssued(), "No wait, it's a Ford.", said("No wait, it's a Ford.", 0.1, 0.92), 3);
    const changed = applyIntake(ctx, { kind: 'update', slots: { vehicleMake: 'Ford' } }, CONFIG, { callerTurn: 3 });

    expect(state(changed).nextAction).toBe('CONFIRM_DETAILS');
    expect(changed.context.judgments?.confirmation).toBeUndefined();
  });

  it('applies the same check to the callback number', () => {
    const asked = run(fresh(), [everything, 1]).context;
    const ctx = heard(asked, 'No, use my work number.', said('No, use my work number.', 0.05, 0.9), 2);
    const answered = applyIntake(ctx, { kind: 'update', slots: {}, callerIdConfirmed: true }, CONFIG, { callerTurn: 2 });

    expect(answered.context.phoneConfirmed).toBe(false);
    expect(answered.output.rejected).toEqual([expect.objectContaining({ field: 'callerIdConfirmed', reason: expect.stringContaining('correcting') })]);
  });
});

describe('the backend acts on a clear yes the model did not save', () => {
  const said = (text: string, confirms: number, corrects: number): CallJudgments => ({
    confirmation: { text, callerTurn: -1, confirms, corrects },
  });
  /** What the gateway applies once the judge has read the caller's line. */
  const judged = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn: number) =>
    applyIntake(ctx, { kind: 'judgment', text, judgments }, CONFIG, { callerTurn, defaultRegionPrefix: '+1', emergencyNumber: '911' });
  /** Every detail saved on turn 1; the number question is put on that turn. */
  const numberAsked = () => run(fresh(), [everything, 1]).context;
  /** The number confirmed on turn 2, and the read-back put on that turn. */
  const readBackIssued = () => run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;

  it('confirms the number on a clear yes, on a later turn than the question', () => {
    // The real calls: "Yes." to the number question three times, judged 0.96, nothing saved.
    expect(state(applyIntake(numberAsked(), { kind: 'state' }, CONFIG, { callerTurn: 1 })).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    const result = judged(numberAsked(), 'Yes.', said('Yes.', 0.96, 0.04), 2);

    expect(result.context.phoneConfirmed).toBe(true);
    expect(result.context.pendingConfirmation).toBeNull();
    expect(result.context.fieldSources?.customerPhone).toBe('caller_id');
    expect(result.plan.action).toBe('CONFIRM_DETAILS');
    expect(payloads(result.effects, CallEventType.CONFIRMATION_JUDGED)).toEqual([
      expect.objectContaining({ kind: 'callback_number', text: 'Yes.', confirms: 0.96, turn: 2 }),
    ]);
    expect(payloads(result.effects, CallEventType.FIELD_EXTRACTED)).toEqual([
      expect.objectContaining({ field: 'customerPhone', value: '+18174098408', source: 'caller_id_confirmed: the caller said "Yes."' }),
    ]);
  });

  it('does not take a yes on the turn the question was put, or one that corrects something', () => {
    expect(judged(numberAsked(), 'Yes.', said('Yes.', 0.96, 0.04), 1).context.phoneConfirmed).toBe(false);
    expect(judged(numberAsked(), 'No, use my work number.', said('No, use my work number.', 0.05, 0.9), 2).context.phoneConfirmed).toBe(false);
    expect(judged(numberAsked(), "Yes, but it's my wife's phone.", said("Yes, but it's my wife's phone.", 0.8, 0.6), 2).context.phoneConfirmed).toBe(false);
    expect(judged(numberAsked(), 'Maybe.', said('Maybe.', 0.5, 0.1), 2).context.phoneConfirmed).toBe(false);
  });

  it('does not take a yes to something else for a yes to the number', () => {
    const inDanger = { ...numberAsked(), safety: { hazard: 'an accident', issuedAtTurn: null } };
    expect(judged(inDanger, 'Yes.', said('Yes.', 0.96, 0.04), 2).context.phoneConfirmed).toBe(false);
  });

  it('lets the model report the same yes afterwards without complaint', () => {
    const confirmed = judged(numberAsked(), 'Yes.', said('Yes.', 0.96, 0.04), 2).context;
    const reported = applyIntake(confirmed, { kind: 'update', slots: {}, callerIdConfirmed: true }, CONFIG, { callerTurn: 2 });
    expect(reported.output.rejected).toEqual([]);
    expect(logged(reported.effects, CallEventType.CONFIRMATION_REJECTED)).toBe(false);
    expect(reported.context.phoneConfirmed).toBe(true);
  });

  it('completes the request on a clear yes to the read-back', () => {
    const result = judged(readBackIssued(), "Yep, that's it.", said("Yep, that's it.", 0.95, 0.03), 3);

    expect(result.ended).toBe(true);
    expect(result.context.detailsConfirmed).toBe(true);
    expect(result.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(true);
    expect(logged(result.effects, CallEventType.LEAD_CREATED)).toBe(true);
    expect(payloads(result.effects, CallEventType.CONFIRMATION_JUDGED)).toEqual([expect.objectContaining({ kind: 'details', text: "Yep, that's it." })]);
    expect(result.plan.action).toBe('CLOSE');
  });

  describe('after the caller has said something in the read-back is wrong', () => {
    // The simulated call: "No, wait, it's a Honda Accord, not a Civic." over
    // the read-back, the model said "Alright." and saved nothing, and the
    // caller's next "Yes, that's right." completed the request: a confirmed
    // lead for a Civic.
    const CORRECTION = "No, wait, it's a Honda Accord, not a Civic.";
    const corrected = () => judged(readBackIssued(), CORRECTION, said(CORRECTION, 0.05, 0.9), 3);

    it('does not take a yes while nothing has been changed: the details are read back again first', () => {
      expect(corrected().context.pendingConfirmation).toEqual(expect.objectContaining({ kind: 'details', correctedTurn: 3 }));

      const yes = judged(corrected().context, "Yes, that's right.", said("Yes, that's right.", 0.9, 0.05), 4);
      expect(yes.ended).toBe(false);
      expect(yes.context.detailsConfirmed).toBeFalsy();
      expect(yes.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(false);
      expect(payloads(yes.effects, CallEventType.CONFIRMATION_REJECTED)).toEqual([expect.objectContaining({ kind: 'details', judged: "Yes, that's right." })]);
      expect(yes.plan.action).toBe('CONFIRM_DETAILS');

      // Read back again on that turn: a yes on the turn after is a yes to what they have just heard.
      const again = applyIntake(yes.context, { kind: 'state' }, CONFIG, { callerTurn: 4 }).context;
      const done = judged(again, 'Yes.', said('Yes.', 0.95, 0.03), 5);
      expect(done.ended).toBe(true);
      expect(done.context.detailsConfirmed).toBe(true);
    });

    it('refuses the model\'s own report of that yes the same way', () => {
      const reported = applyIntake(corrected().context, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 4 });
      expect(reported.ended).toBe(false);
      expect(reported.output).toEqual(expect.objectContaining({ success: false, needsConfirmation: true, reason: expect.stringContaining('Read the details back again') }));
      expect(reported.plan.action).toBe('CONFIRM_DETAILS');
    });

    it('takes the yes once the correction is saved and the new details have been read back', () => {
      const saved = run(corrected().context, [{ kind: 'update', slots: { vehicleModel: 'Accord' } }, 3]).context;
      expect(saved.pendingConfirmation?.correctedTurn).toBeUndefined();
      const done = judged(saved, 'Yes.', said('Yes.', 0.95, 0.03), 4);
      expect(done.ended).toBe(true);
      expect(done.context.values.vehicleModel).toBe('Accord');
    });
  });

  it('does not complete on the turn the read-back was put, on a stale read-back, or one the caller cut short', () => {
    expect(judged(readBackIssued(), 'Yes.', said('Yes.', 0.95, 0.03), 2).ended).toBe(false);

    const changed = { ...readBackIssued(), fieldVersion: (readBackIssued().fieldVersion ?? 0) + 1 };
    expect(judged(changed, 'Yes.', said('Yes.', 0.95, 0.03), 3).ended).toBe(false);

    // The real call: "Yes, yes, it's the best number" over the read-back, heard as far as the number.
    const cut = applyIntake(readBackIssued(), { kind: 'read_back_cut', heard: 'Let me read that back. Your name is Mike' }, CONFIG).context;
    expect(judged(cut, "Yes, yes, it's the best number to reach me.", said("Yes, yes, it's the best number to reach me.", 0.95, 0.04), 3).ended).toBe(false);
  });

  it('completes on a yes after a cut read-back has been finished', () => {
    const cut = applyIntake(readBackIssued(), { kind: 'read_back_cut', heard: 'Let me read that back. Your name is Mike' }, CONFIG).context;
    // Told to finish it on turn 3; the caller answers on turn 4.
    const resumed = applyIntake(cut, { kind: 'state' }, CONFIG, { callerTurn: 3 }).context;
    expect(judged(resumed, 'Yes, all correct.', said('Yes, all correct.', 0.95, 0.03), 4).ended).toBe(true);
  });

  it('treats a complete_request from the model after that as already done', () => {
    const done = judged(readBackIssued(), "Yep, that's it.", said("Yep, that's it.", 0.95, 0.03), 3).context;
    const again = applyIntake(done, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 3 });
    expect(again.ended).toBe(true);
    expect(again.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(false);
  });
});

describe('a question the turn opened with, when the year takes its place', () => {
  // Everything but the make and model, which are asked for once on turn 1.
  const asked = () =>
    run(fresh(), [
      { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleType: 'pickup', vehicleCondition: 'broke down', vehicleMovable: false, customerName: 'Mike' } },
      1,
    ]);

  it('is not left pending: a yes to the year does not confirm the number', () => {
    expect(state(asked().last).nextAction).toBe('ASK_VEHICLE_DETAIL');
    // Turn 2 opens with the number question, since the make and model have been asked for...
    const opened = run(asked().context, [{ kind: 'state' }, 2]);
    expect(state(opened.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    expect(opened.context.pendingConfirmation).toMatchObject({ kind: 'callback_number', callerTurn: 2 });
    // ...and the caller gives them. The year is asked, and the number question was never heard.
    const given = run(opened.context, [{ kind: 'update', slots: { vehicleMake: 'Ford', vehicleModel: 'F-150' } }, 2]);
    expect(state(given.last).nextAction).toBe('ASK_VEHICLE_YEAR');
    expect(given.context.pendingConfirmation).toBeNull();
    expect(given.context.asked?.CONFIRM_CALLBACK_NUMBER).toBeUndefined();

    // Turn 3: "Yes, a 2015." The number question is put for the first time, in its first words, after it.
    const year = run(given.context, [{ kind: 'state' }, 3], [{ kind: 'update', slots: {}, vehicleYear: '2015', callerIdConfirmed: true }, 3]);
    expect(year.context.vehicleYear).toBe('2015');
    expect(year.context.phoneConfirmed).toBe(false);
    expect(year.last.output.rejected).toEqual([expect.objectContaining({ field: 'callerIdConfirmed' })]);
    expect(state(year.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    expect(state(year.last).ask).toContain('Say it like: "Is this the best number to reach you on?"');
    // Turn 4: now the yes is to the number.
    const yes = run(year.context, [{ kind: 'state' }, 4], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 4]);
    expect(yes.context.phoneConfirmed).toBe(true);
    expect(state(yes.last).nextAction).toBe('CONFIRM_DETAILS');
  });
});

describe('real call 42eea36e, as the backend takes it now', () => {
  // 22 November 2026. The owner found it worse than the call before: the
  // vehicle question was "What are you driving?" and the make, model and year
  // were never asked for by name; the answer to the safety check went out as
  // the caller's note; and the read-back took ten seconds, the caller hung up
  // six seconds in, and the lead went out unconfirmed. The model's tool calls
  // are the ones it made on that call, turn for turn, up to the vehicle.
  const speech = (text: string, turn: number): [IntakeOperation, number] => [{ kind: 'caller_speech', text }, turn];
  const opened = (turn: number): [IntakeOperation, number] => [{ kind: 'state' }, turn];
  const saved = (slots: Record<string, unknown>, turn: number, extra: Partial<Extract<IntakeOperation, { kind: 'update' }>> = {}): [IntakeOperation, number] => [
    { kind: 'update', slots, callerIdConfirmed: null, ...extra },
    turn,
  ];

  const STEPS: Array<[IntakeOperation, number]> = [
    opened(1),
    speech("Hi, how's it going?", 1),
    opened(2),
    saved({ serviceType: 'tow', vehicleCondition: 'crashed' }, 2),
    speech('Yeah, so it crashed.', 2),
    opened(3),
    saved({ additionalNotes: "Yeah. Okay. And they're safe." }, 3),
    speech('Yeah, okay.', 3),
    opened(4),
    saved({ location: 'West Avenue 29th Street' }, 4),
    speech('I am in West Avenue 29th Street.', 4),
    opened(5),
    saved({}, 5, { unsure: ['location'] }),
    speech("No, that's it.", 5),
    opened(6),
  ];
  const upToTheVehicle = () => run(fresh(), ...STEPS);
  /** As far as the turn after the street was saved: the plan put as turn 5 opens. */
  const afterTheStreet = () => run(fresh(), ...STEPS.slice(0, STEPS.findIndex(([, turn]) => turn === 5) + 1));

  it('does not send the answer to the safety check out as a note', () => {
    const call = upToTheVehicle();
    expect(call.context.values.additionalNotes).toBeUndefined();
    expect(payloads(call.effects, CallEventType.FIELD_REJECTED)).toContainEqual(expect.objectContaining({ field: 'additionalNotes', value: "Yeah. Okay. And they're safe." }));
    expect(buildLeadNotes(call.context)).not.toContain("they're safe");
  });

  it('asks for the make and model by name, and for the year once it has the name', () => {
    // More of a street is asked for once (`locationDetailLimit`): the vehicle is asked about on the turn after, by name.
    const first = afterTheStreet();
    expect(state(first.last).nextAction).toBe('ASK_VEHICLE');
    expect(state(first.last).ask).toContain(`Say it like: "What's the make and model?"`);
    expect(state(first.last).ask).not.toContain('What are you driving?');
    // Still the question on the turn after that, in its other words: never "What are you driving?".
    const call = upToTheVehicle();
    expect(state(call.last).nextAction).toBe('ASK_VEHICLE');
    expect(state(call.last).ask).toContain('Say it like: "What kind of vehicle is it? Just car, SUV or truck is fine."');
    expect(state(call.last).ask).not.toContain('What are you driving?');

    // "I'm driving a Civic.": the model saved Honda Civic, as it did on the call. A make it filled in from a Civic is not asked about.
    const civic = run(call.context, saved({ vehicleMake: 'Honda', vehicleModel: 'Civic' }, 6), speech("I'm driving a civic.", 6));
    // What is wrong ("crashed") and that it cannot move were saved already: the name is next, as on the call.
    expect(state(run(civic.context, opened(6)).last).nextAction).toBe('ASK_CUSTOMER_NAME');
    const named = run(civic.context, opened(7), saved({ customerName: 'Michael' }, 7), speech('Michael.', 7));
    const year = run(named.context, opened(7));
    expect(state(year.last).nextAction).toBe('ASK_VEHICLE_YEAR');
    expect(state(year.last).ask).toContain('Say it like: "What year is the Civic?"');
  });

  it('reads back two short sentences, with the year, and none of what the caller hung up during', () => {
    const civic = run(upToTheVehicle().context, saved({ vehicleMake: 'Honda', vehicleModel: 'Civic' }, 6), speech("I'm driving a civic.", 6));
    const named = run(civic.context, opened(7), saved({ customerName: 'Michael' }, 7), speech('Michael.', 7));
    // The year, which the model saves nothing for here: the backend takes it from the answer.
    const year = run(named.context, opened(8), speech("It's a 2019.", 8));
    expect(year.context.vehicleYear).toBe('2019');
    expect(state(run(year.context, opened(8)).last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    const confirmed = run(year.context, opened(9), saved({}, 9, { callerIdConfirmed: true }), speech('Yes.', 9));
    expect(state(confirmed.last).nextAction).toBe('CONFIRM_DETAILS');

    const said = renderReadBack(state(confirmed.last).readBack!);
    expect(said).toBe("A tow for the 2019 Honda Civic at West Avenue 29th Street. We'll call you back on this number. Did I get all that right?");
    // It was 46 words and 10.4 s: "Let me make sure I've got this right. Michael, you need a tow; the Honda Civic is at West
    // Avenue 29th Street; it can't move; the problem is crashed; and we'll call you back on the number you're calling from. ..."
    expect(said.split(/\s+/).length).toBeLessThanOrEqual(26);
    expect(said).not.toMatch(/Michael|can't move|the problem is|crashed/);

    // The lead keeps every detail the read-back leaves out.
    expect(confirmed.context.values).toMatchObject({ customerName: 'Michael', vehicleCondition: 'crashed', vehicleMovable: false });
    expect(buildLeadNotes(confirmed.context)).toContain('Vehicle year: 2019.');
  });
});

describe('a caller who does not know what they are driving (real call 4dbce454)', () => {
  // "What's the make and model?" "I'm not sure." "What kind of car is it, make and model if you
  // know it?" "No, I don't know." "What sort of vehicle is it?" "It's a SUV." "Do you know the
  // make and model?": asked for a fourth time, after two answers that they did not know.
  const base: IntakeOperation = {
    kind: 'update',
    slots: { serviceType: 'tow', location: '123 Main Street', vehicleCondition: "it's not starting", vehicleMovable: false },
  };
  /** The vehicle question put on turn 1 and again on turn 2, where the caller answers `line`. */
  const answered = (line: string) => run(fresh(), [base, 1], [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: line }, 2]).context;

  it('asks only for the kind of vehicle after one "I\'m not sure", and never for the make and model again', () => {
    expect(state(run(fresh(), [base, 1]).last).nextAction).toBe('ASK_VEHICLE');
    expect(answered("I'm not sure.").vehicleNotKnown).toBe(1);

    // Their words are read with the state of the turn they are said on: the second and last ask of the vehicle
    // is for its kind, in that question's own first words.
    const asked = run(fresh(), [base, 1]);
    const next = applyIntake(asked.context, { kind: 'state' }, CONFIG, { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn: 2, callerSaid: "I'm not sure." });
    expect(next.context.vehicleNotKnown).toBe(1);
    expect(state(next).nextAction).toBe('ASK_VEHICLE');
    expect(state(next).ask).toContain("don't ask for those again");
    expect(state(next).ask).toContain('What kind of vehicle is it: a car, an SUV, a truck?');

    // "It's a SUV.": the kind is saved, and the name is next, not the make and model.
    const saved = run(next.context, [{ kind: 'update', slots: { vehicleType: 'SUV' } }, 3]);
    expect(state(saved.last).nextAction).toBe('ASK_CUSTOMER_NAME');
  });

  it('leaves the vehicle for the towing team after a second "I don\'t know"', () => {
    const twice = run(answered("I'm not sure."), [{ kind: 'state' }, 3], [{ kind: 'caller_speech', text: "No, I don't know." }, 3]).context;
    expect(twice.vehicleNotKnown).toBe(2);
    expect(state(run(twice, [{ kind: 'state' }, 4]).last).nextAction).toBe('ASK_CUSTOMER_NAME');
  });

  it('counts it only as an answer to the vehicle question, and only when it says nothing else', () => {
    expect(answered("I don't know, it's a Honda I think.").vehicleNotKnown).toBeUndefined();
    const elsewhere = run(fresh(), [{ kind: 'state' }, 1], [{ kind: 'caller_speech', text: "I don't know." }, 2]).context;
    expect(elsewhere.vehicleNotKnown).toBeUndefined();
  });

  describe('the kind of vehicle, in their own words (real call c2f3acef)', () => {
    // "It's an SUV. I don't know the make and model.", then "I don't know.", then "An SUV.": said three ways and
    // never saved, because the reply made each time was not one that quoted it. The team got a callback "to ask
    // what you're driving".
    it('is saved from their answer to the vehicle question, whoever makes the reply', () => {
      expect(answered("It's an SUV.").values.vehicleType).toBe('SUV');
      expect(answered('A pickup.').values.vehicleType).toBe('pickup');
      expect(answered("It's an SUV. I don't know the make and model.").values.vehicleType).toBe('SUV');
      const events = run(fresh(), [base, 1], [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: "It's an SUV." }, 2]).effects;
      expect(JSON.stringify(events)).toContain("the caller's answer to the vehicle question");
    });

    it('is saved from their answer to the second ask, after they have said that they do not know, and the vehicle is no longer left for the team', () => {
      // Asked twice, and no third time: the plan of turn 3 has moved on by the time their answer to the second ask is read.
      const then = run(answered("I'm not sure."), [{ kind: 'state' }, 3], [{ kind: 'caller_speech', text: 'An SUV.' }, 3]);
      expect(then.context.values.vehicleType).toBe('SUV');
      expect(state(then.last).nextAction).toBe('ASK_CUSTOMER_NAME');
      expect(state(then.last).missing).not.toContain('vehicle');
    });

    it('is not read from anything but a plain naming of it, on the turn that answers the vehicle question', () => {
      expect(answered("I don't have a car.").values.vehicleType).toBeUndefined();
      expect(answered("It's not a truck.").values.vehicleType).toBeUndefined();
      expect(answered('I think so.').values.vehicleType).toBeUndefined();
      // "My car" in answer to what help they need says nothing of what kind it is.
      const elsewhere = run(fresh(), [{ kind: 'state' }, 1], [{ kind: 'caller_speech', text: 'My car broke down.' }, 2]).context;
      expect(elsewhere.values.vehicleType).toBeUndefined();
    });

    it('is read from a line a second transcript has differently too, from whichever reading names it', () => {
      // Held back on such turns, "an SUV" went unread and the question was asked again.
      const disputed = run(fresh(), [base, 1], [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: "It's an SUV.", disputed: true }, 2]).context;
      expect(disputed.values.vehicleType).toBe('SUV');
      const heard = { openai: "It's in a UV.", live: "It's an SUV.", liveFinal: true, disputed: true };
      const second = run(fresh(), [base, 1], [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: "It's in a UV.", disputed: true, heard } as IntakeOperation, 2]).context;
      expect(second.values.vehicleType).toBe('SUV');
    });

    it('leaves a vehicle already saved alone', () => {
      const saved = run(fresh(), [{ ...base, slots: { ...base.slots, vehicleMake: 'Honda' } }, 1], [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: "It's a car." }, 2]).context;
      expect(saved.values.vehicleType).toBeUndefined();
    });
  });
});

describe('more of a location: a street asked about once, a place with no road twice (real calls c2f3acef, 0cf1736c, 7a0baa79)', () => {
  // "Where on Michael Avenue, a house number or a cross street?" was asked once. The answer came back garbled; the
  // plan was made again within the turn, read "asked 2/2", and moved on: "Got it. What's the make and model?".
  const street: IntakeOperation = { kind: 'update', slots: { serviceType: 'tow', location: 'Michael Avenue' } };
  const noRoad: IntakeOperation = { kind: 'update', slots: { serviceType: 'tow', location: 'downtown' } };

  it('asks about a street once: still on the turn that request is counted, and not after the caller has had a turn to answer it', () => {
    const first = run(fresh(), [street, 1]);
    expect(state(first.last).nextAction).toBe('ASK_LOCATION_DETAIL');
    expect(first.context.locationDetailAttempts).toBe(1);
    // Counted, and not put yet: the plan made again within the turn is the same request.
    expect(state(run(first.context, [{ kind: 'state' }, 1]).last).nextAction).toBe('ASK_LOCATION_DETAIL');
    // Their answer, which nobody could read: the street alone is taken as the best there is, and the cross street is not asked for again.
    const second = run(first.context, [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: 'Across the survey.' }, 2], [{ kind: 'state' }, 2]);
    expect(second.context.locationDetailAttempts).toBe(1);
    expect(state(second.last).nextAction).toBe('ASK_VEHICLE');
    expect(second.last.plan.because.join(' ')).toContain('detail asked 1/1');
  });

  it('still asks about a place with no road on the turn its second request is counted: that request has not been put yet', () => {
    const first = run(fresh(), [noRoad, 1]);
    expect(state(first.last).nextAction).toBe('ASK_LOCATION_DETAIL');
    // Their answer to the first request, which nobody could read: the turn's plan, and the plan made again after their words.
    const second = run(first.context, [{ kind: 'state' }, 2], [{ kind: 'caller_speech', text: 'Across the survey.' }, 2], [{ kind: 'state' }, 2]);
    expect(second.context.locationDetailAttempts).toBe(2);
    expect(state(second.last).nextAction).toBe('ASK_LOCATION_DETAIL');
    // The second request is in other words, with a way out in them.
    expect(state(second.last).ask).toContain(`Say it like: "Any landmark near you, a gas station or a store? If not, that's okay."`);
    // Once they have had a turn to answer the second, what is saved is taken as the best there is.
    expect(state(run(second.context, [{ kind: 'state' }, 3]).last).nextAction).not.toBe('ASK_LOCATION_DETAIL');
  });
});

describe('a yes to the read-back with a question after it (real call 4dbce454)', () => {
  // "Did I get all that right?" "Yeah, but how soon will he call me back?": judged a correction
  // (0.79), so the next "Okay." was refused and the details were read out a second time.
  const LINE = 'Yeah, but how soon will he call me back?';
  const readBackIssued = () => run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;
  const judged = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn: number) =>
    applyIntake(ctx, { kind: 'judgment', text, judgments }, CONFIG, { callerTurn, defaultRegionPrefix: '+1', emergencyNumber: '911' });
  const asked = (topic: 'eta' | 'other'): CallJudgments => ({
    confirmation: { text: LINE, callerTurn: -1, confirms: 0.12, corrects: 0.79 },
    move: { text: LINE, callerTurn: -1, move: 'question', confidence: 0.98, topic },
  });

  it('is not a correction: nothing is marked wrong, and the model\'s report of the next yes stands', () => {
    const after = judged(readBackIssued(), LINE, asked('eta'), 3);
    expect(after.ended).toBe(false);
    expect(after.context.pendingConfirmation?.correctedTurn).toBeUndefined();
    expect(after.plan.ask).not.toContain("said something isn't right");

    const done = applyIntake(after.context, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 4 });
    expect(done.ended).toBe(true);
  });

  it('is still one when the judge does not have it as a question about the wait or the price', () => {
    const after = judged(readBackIssued(), LINE, asked('other'), 3);
    expect(after.context.pendingConfirmation?.correctedTurn).toBe(3);
  });

  it('is still one when the line opens with no yes', () => {
    const line = 'But how soon will he call me back? The address is wrong.';
    const after = judged(
      readBackIssued(),
      line,
      { confirmation: { text: line, callerTurn: -1, confirms: 0.05, corrects: 0.9 }, move: { text: line, callerTurn: -1, move: 'question', confidence: 0.98, topic: 'eta' } },
      3,
    );
    expect(after.context.pendingConfirmation?.correctedTurn).toBe(3);
  });
});

/**
 * What the backend does with a turn two settled transcripts disagree on. It
 * has the same text the judge has, and no audio: it cannot say which was
 * spoken, so nothing that matters is written down as said on its word.
 */
describe('a turn two transcripts disagree on', () => {
  const said = (text: string, confirms: number, corrects: number): CallJudgments => ({ confirmation: { text, callerTurn: -1, confirms, corrects } });
  const judged = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn: number, disputed?: 'words' | 'answer') =>
    applyIntake(ctx, { kind: 'judgment', text, judgments, ...(disputed ? { disputed } : {}) }, CONFIG, { callerTurn, defaultRegionPrefix: '+1', emergencyNumber: '911' });
  const numberAsked = () => run(fresh(), [everything, 1]).context;
  const readBackIssued = () => run(fresh(), [everything, 1], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 2]).context;

  it('a detail saved as not clearly heard is not asked about mid-call, stays marked, and is confirmed when it is sent again', () => {
    const saved = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '5532 Big River Drive, Fort Worth' }, callerIdConfirmed: null, unsure: ['location'] }, 1]);
    expect(saved.context.fieldSources?.location).toBe('unsure');
    // The call goes on to the next thing; the doubt is for the read-back.
    expect(saved.last.plan.action).toBe('ASK_VEHICLE');
    expect(saved.last.plan.clarify).toBeUndefined();
    expect(buildLeadNotes(saved.context) ?? '').toMatch(/was not clearly heard; please confirm/);

    const again = run(saved.context, [{ kind: 'update', slots: { location: '5532 Big River Drive, Fort Worth' }, callerIdConfirmed: null }, 2]);
    expect(again.context.fieldSources?.location).toBe('stated');
    expect(again.last.plan.action).not.toBe('CLARIFY_FIELD');
  });

  it('a detail saved before the second transcript came is kept as not clearly heard from then on, with both readings on the trail', () => {
    const saved = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '5532 Big River Drive, Fort Worth' }, callerIdConfirmed: null }, 1]);
    expect(saved.context.fieldSources?.location).toBe('stated');

    const held = applyIntake(saved.context, { kind: 'heard_two_ways', fields: ['location'], readings: ["I'm at 5530 Big River.", "I'm at 5532 Big Rivera Dry."] }, CONFIG, { callerTurn: 1 });
    expect(held.context.fieldSources?.location).toBe('unsure');
    expect(held.context.values.location).toBe(saved.context.values.location);
    // Marked, and not asked about: the plan is the next question, as it was.
    expect(held.plan.action).toBe('ASK_VEHICLE');
    expect(payloads(held.effects, CallEventType.FIELD_EXTRACTED)).toEqual([
      expect.objectContaining({ field: 'location', source: expect.stringContaining('"I\'m at 5530 Big River." / "I\'m at 5532 Big Rivera Dry."') }),
    ]);
    // It is not an ask of the caller's, and not a plan delivered to the model.
    expect(logged(held.effects, CallEventType.TOOL_CALL)).toBe(false);
  });

  it('leaves alone a detail that was never saved, one already in doubt, and the number they rang from', () => {
    const saved = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow' }, callerIdConfirmed: null }, 1]).context;
    const held = applyIntake(saved, { kind: 'heard_two_ways', fields: ['location', 'customerPhone'], readings: ['a', 'b'] }, CONFIG, { callerTurn: 1 });
    expect(held.context.fieldSources?.location).toBeUndefined();
    expect(held.context.fieldSources?.customerPhone).not.toBe('unsure');
    expect(held.effects).toEqual([]);
  });

  it('does not act on a yes to the number that only one transcript has', () => {
    // Undisputed, the same judgment confirms the number.
    expect(judged(numberAsked(), 'Yes.', said('Yes.', 0.96, 0.04), 2).context.phoneConfirmed).toBe(true);
    const result = judged(numberAsked(), 'Yes.', said('Yes.', 0.96, 0.04), 2, 'answer');
    expect(result.context.phoneConfirmed).toBe(false);
    expect(result.plan.action).toBe('CONFIRM_CALLBACK_NUMBER');
  });

  it('does not complete the request on a yes to the read-back that only one transcript has, from the judge or from the model', () => {
    const fromJudge = judged(readBackIssued(), 'Yes.', said('Yes.', 0.95, 0.03), 3, 'answer');
    expect(fromJudge.ended).toBe(false);
    expect(fromJudge.context.detailsConfirmed).not.toBe(true);
    expect(fromJudge.effects.some((e) => e.type === 'CREATE_LEAD')).toBe(false);

    const fromModel = applyIntake(readBackIssued(), { kind: 'complete', callerConfirmed: true, disputed: true }, CONFIG, { callerTurn: 3 });
    expect(fromModel.ended).toBe(false);
    expect(fromModel.context.detailsConfirmed).not.toBe(true);
    expect(fromModel.output).toMatchObject({ success: false, needsConfirmation: true });
    expect(String(fromModel.output.reason)).toMatch(/was that a yes/i);
    expect(logged(fromModel.effects, CallEventType.CONFIRMATION_REJECTED)).toBe(true);

    // The next yes, heard one way, completes it.
    const next = applyIntake(fromModel.context, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: 4 });
    expect(next.context.detailsConfirmed).toBe(true);
  });

  it('still acts on a yes both transcripts have, on a turn they dispute elsewhere', () => {
    const result = judged(readBackIssued(), "Yep, that's it.", said("Yep, that's it.", 0.95, 0.03), 3, 'words');
    expect(result.context.detailsConfirmed).toBe(true);
  });

  it('keeps a service the judge read from one of the two transcripts as not clearly heard, and has it checked', () => {
    const service: CallJudgments = { service: { text: "It's not starting.", callerTurn: -1, service: 'tow', confidence: 0.9, alternatives: [] } as never };
    const plain = applyIntake(fresh(), { kind: 'judgment', text: "It's not starting.", judgments: service }, CONFIG, { callerTurn: 1 });
    const disputed = applyIntake(fresh(), { kind: 'judgment', text: "It's not starting.", judgments: service, disputed: 'words' }, CONFIG, { callerTurn: 1 });
    // Whatever the judge's reading gives undisputed, a disputed one gives the same value, in doubt.
    expect(disputed.context.values.serviceType).toBe(plain.context.values.serviceType);
    if (plain.context.values.serviceType) {
      expect(plain.context.fieldSources?.serviceType).toBe('inferred');
      expect(disputed.context.fieldSources?.serviceType).toBe('unsure');
    }
  });

  it('writes the line with both readings beside it, and takes no detail from its words alone', () => {
    const heard = { live: 'My name is Caleb.', liveFinal: true, liveConfidence: 0.91, placedBy: 'audio' as const, source: 'openai' as const, disputed: true };
    const asked = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '5532 Big River Drive, Fort Worth', vehicleMake: 'Ford', vehicleModel: 'Explorer' }, callerIdConfirmed: null }, 1]).context;
    const plain = applyIntake(asked, { kind: 'caller_speech', text: 'My name is Jacob.' }, CONFIG, { callerTurn: 2 });
    const disputed = applyIntake(asked, { kind: 'caller_speech', text: 'My name is Jacob.', disputed: true, heard }, CONFIG, { callerTurn: 2 });

    expect(payloads(disputed.effects, CallEventType.CUSTOMER_SPEECH)).toEqual([{ transcript: 'My name is Jacob.', heard }]);
    expect(payloads(plain.effects, CallEventType.CUSTOMER_SPEECH)).toEqual([{ transcript: 'My name is Jacob.' }]);
    // The name the rules would keep from the words in case nobody saves it is not kept from a disputed line.
    expect(disputed.context.values.customerName).toBeUndefined();
    // Only among the lines the caller said, which a save is held to (`callerLines`), with the other reading.
    expect(JSON.stringify({ ...disputed.context, callerLines: [] })).not.toContain('Jacob');
    expect(disputed.context.callerLines).toEqual(['My name is Jacob.', 'My name is Caleb.']);
  });

  it('a correction on the next turn is saved as said, and takes the doubt with it', () => {
    const saved = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '5530 Big River Drive, Fort Worth' }, callerIdConfirmed: null, unsure: ['location'] }, 1]);
    expect(saved.context.fieldSources?.location).toBe('unsure');
    expect(saved.last.plan.action).not.toBe('CLARIFY_FIELD');
    // "No, 5532." The model saves what they said, on a turn heard one way.
    const corrected = run(saved.context, [{ kind: 'update', slots: { location: '5532 Big River Drive, Fort Worth' }, callerIdConfirmed: null }, 2]);
    expect(corrected.context.values.location).toContain('5532');
    expect(corrected.context.fieldSources?.location).toBe('stated');
    expect(corrected.last.plan.action).not.toBe('CLARIFY_FIELD');
  });
});

/**
 * A detail kept as not clearly heard, and then said back to the caller in the
 * read-back: a plain yes to it is the caller confirming it.
 */
describe('a yes to the read-back, for details that were not clearly heard', () => {
  const said = (text: string, confirms: number, corrects: number): CallJudgments => ({ confirmation: { text, callerTurn: -1, confirms, corrects } });
  const judged = (ctx: ConversationContext, text: string, judgments: CallJudgments, callerTurn: number) =>
    applyIntake(ctx, { kind: 'judgment', text, judgments }, CONFIG, { callerTurn, defaultRegionPrefix: '+1', emergencyNumber: '911' });
  /** Everything saved on turn 1 with `unsure` in doubt, each checked once; the number confirmed; the read-back put. */
  const readBackWith = (unsure: Array<NonNullable<Extract<IntakeOperation, { kind: 'update' }>['unsure']>[number]>) => {
    let step = run(fresh(), [{ ...everything, unsure } as IntakeOperation, 1]);
    let turn = 1;
    // Each doubt is checked with the caller once (`CLARIFY_FIELD`), and left standing when they say nothing new.
    while (step.last.plan.action === 'CLARIFY_FIELD' && turn < 8) {
      turn += 1;
      step = run(step.context, [{ kind: 'state' }, turn]);
    }
    turn += 1;
    step = run(step.context, [{ kind: 'update', slots: {}, callerIdConfirmed: true }, turn]);
    expect(['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION']).toContain(step.last.plan.action);
    return { context: step.context, turn };
  };

  it('clears the mark on what the read-back said aloud, and leaves it on what it did not', () => {
    const { context, turn } = readBackWith(['location', 'vehicleMake', 'customerName']);
    expect(context.fieldSources).toMatchObject({ location: 'unsure', vehicleMake: 'unsure', customerName: 'unsure' });

    const done = judged(context, 'Yes.', said('Yes.', 0.96, 0.03), turn + 1);
    expect(done.context.detailsConfirmed).toBe(true);
    // The address and the vehicle were read back, and they said yes to them.
    expect(done.context.fieldSources).toMatchObject({ location: 'stated', vehicleMake: 'stated' });
    // Their name is not in the read-back: nobody has confirmed it.
    expect(done.context.fieldSources?.customerName).toBe('unsure');
    // The values are as they were.
    expect(done.context.values).toMatchObject({ location: context.values.location, vehicleMake: context.values.vehicleMake, customerName: context.values.customerName });

    const notes = buildLeadNotes(done.context) ?? '';
    expect(notes).not.toMatch(/Location .* was not clearly heard/i);
    expect(notes).toMatch(/was not clearly heard; please confirm/);
    // On the trail: what was confirmed, by which words, and that it had been in doubt.
    const cleared = payloads(done.effects, CallEventType.FIELD_EXTRACTED).filter((payload) => String(payload.source).startsWith('confirmed: read back'));
    expect(cleared.map((payload) => payload.field).sort()).toEqual(['location', 'vehicleMake']);
    expect(String(cleared[0]!.source)).toContain('"Yes."');
  });

  it('confirms the request on a yes with a question after it, and clears no mark on it', () => {
    const { context, turn } = readBackWith(['location']);
    const line = 'Yep. And how long do you think it will take?';
    const done = judged(context, line, said(line, 0.9, 0.05), turn + 1);
    expect(done.context.detailsConfirmed).toBe(true);
    expect(done.context.fieldSources?.location).toBe('unsure');
    expect(buildLeadNotes(done.context) ?? '').toMatch(/was not clearly heard; please confirm/);
  });

  it('clears nothing on a yes whose words are not known: the model saying they said yes is not their words', () => {
    const { context, turn } = readBackWith(['location']);
    const done = applyIntake(context, { kind: 'complete', callerConfirmed: true }, CONFIG, { callerTurn: turn + 1 });
    expect(done.context.detailsConfirmed).toBe(true);
    expect(done.context.fieldSources?.location).toBe('unsure');
  });

  it('clears nothing on an answer that is not a yes, and leaves the request unconfirmed', () => {
    const { context, turn } = readBackWith(['location']);
    const maybe = judged(context, 'I think so, maybe.', said('I think so, maybe.', 0.5, 0.1), turn + 1);
    expect(maybe.context.detailsConfirmed).not.toBe(true);
    expect(maybe.context.fieldSources?.location).toBe('unsure');
  });

  it('leaves a lead with nothing in doubt as it was', () => {
    const { context, turn } = readBackWith([]);
    const done = judged(context, 'Yes.', said('Yes.', 0.96, 0.03), turn + 1);
    expect(done.context.detailsConfirmed).toBe(true);
    expect(payloads(done.effects, CallEventType.FIELD_EXTRACTED).filter((payload) => String(payload.source).startsWith('confirmed: read back'))).toEqual([]);
  });
});

/**
 * A call has no checks of something not clearly heard: each one cost the
 * caller a "Sorry, what was that?" for a detail that was mostly right. The
 * doubt stays on the lead and is said once, in the read-back.
 */
describe('how many times a call checks a detail that was not clearly heard', () => {
  const save = (slots: Record<string, unknown>, unsure: string[], turn: number): [IntakeOperation, number] => [
    { kind: 'update', slots, callerIdConfirmed: null, ...(unsure.length > 0 ? { unsure } : {}) } as IntakeOperation,
    turn,
  ];

  it('checks none: each is left in doubt on the lead without asking about it', () => {
    // Three answers in a row heard two ways.
    const first = run(fresh(), save({ serviceType: 'tow' }, ['serviceType'], 1));
    expect(first.last.plan.action).toBe('ASK_LOCATION');
    expect(first.last.plan.clarify).toBeUndefined();
    const second = run(first.context, save({ location: '5532 Big River Drive, Fort Worth' }, ['location'], 2));
    expect(second.last.plan.action).toBe('ASK_VEHICLE');
    expect(second.last.plan.clarify).toBeUndefined();

    const third = run(second.context, save({ vehicleMake: 'Ford', vehicleModel: 'Explorer' }, ['vehicleMake', 'vehicleModel'], 3));
    // The call goes on to what is still missing.
    expect(third.last.plan.action).not.toBe('CLARIFY_FIELD');
    expect(third.context.clarifications).toBeUndefined();
    // The doubt is not lost, and nothing has been made of it: saved as heard, marked, and on the lead for the towing team.
    expect(third.context.fieldSources).toMatchObject({ vehicleMake: 'unsure', vehicleModel: 'unsure', serviceType: 'unsure', location: 'unsure' });
    expect(buildLeadNotes(third.context) ?? '').toMatch(/was not clearly heard; please confirm/);
  });

  it('counts no check, however many details are in doubt and however often the turn is read', () => {
    const both = run(fresh(), save({ serviceType: 'tow', location: '5532 Big River Drive, Fort Worth' }, ['serviceType', 'location'], 1));
    expect(both.last.plan.action).toBe('ASK_VEHICLE');
    expect(both.context.clarifications).toBeUndefined();
    const again = run(both.context, [{ kind: 'state' }, 1], [{ kind: 'state' }, 1]);
    expect(again.last.plan.action).toBe('ASK_VEHICLE');
    expect(again.context.clarifications).toBeUndefined();
    expect(again.context.fieldSources).toMatchObject({ serviceType: 'unsure', location: 'unsure' });
  });

  it('does not count the ordinary questions of the intake', () => {
    const plain = run(fresh(), save({ serviceType: 'tow' }, [], 1), save({ location: '5532 Big River Drive, Fort Worth' }, [], 2), save({ vehicleMake: 'Ford', vehicleModel: 'Explorer' }, [], 3));
    expect(plain.context.clarifications).toBeUndefined();
    // And a doubt after any number of them is not checked either: it is marked, and the call goes on.
    const doubt = run(plain.context, save({ customerName: 'Jacob' }, ['customerName'], 4));
    expect(doubt.last.plan.action).not.toBe('CLARIFY_FIELD');
    expect(doubt.last.plan.clarify).toBeUndefined();
    expect(doubt.context.fieldSources?.customerName).toBe('unsure');
  });

  it('gives a check back when the caller never heard it, and still does not put one', () => {
    // No check is counted by a call any more; the count is given back where a context holds one.
    const first = run(fresh(), save({ serviceType: 'tow' }, ['serviceType'], 1));
    expect(first.context.clarifications).toBeUndefined();
    const counted: ConversationContext = { ...first.context, clarifications: { count: 1, turn: 1 }, asked: { ...first.context.asked, 'CLARIFY_FIELD:serviceType=tow': { count: 1, turn: 1 } } };
    const unheard = applyIntake(counted, { kind: 'ask_unheard', action: 'CLARIFY_FIELD' }, CONFIG, { callerTurn: 1 });
    expect(unheard.context.clarifications?.count).toBe(0);
    expect(unheard.context.asked?.['CLARIFY_FIELD:serviceType=tow']).toBeUndefined();
    const put = run(unheard.context, [{ kind: 'state' }, 2]);
    expect(put.last.plan.action).not.toBe('CLARIFY_FIELD');
    expect(put.context.clarifications?.count).toBe(0);
  });

  it('starts from none on every call', () => {
    expect(fresh().clarifications).toBeUndefined();
  });
});

describe("the caller's words, read with the turn's state (real call d16a64b4)", () => {
  // "What's wrong with it?" "I don't know what is going on with the car." "Do you need a tow, or something else?"
  // "What did I just say?": the words were read after the reply to them had been chosen, so "I don't know" was
  // followed by a question again. Read with the state of the turn, the plan in the same result has their answer in it.
  const OPTIONS = { defaultRegionPrefix: '+1', emergencyNumber: '911' };
  /** The state of `turn`, read with what the caller said on it. */
  const heard = (ctx: ConversationContext, turn: number, callerSaid: string, callerSaidOther?: string) =>
    applyIntake(ctx, { kind: 'state' }, CONFIG, { ...OPTIONS, callerTurn: turn, callerSaid, ...(callerSaidOther ? { callerSaidOther } : {}) });
  const line = (ctx: ConversationContext, turn: number, text: string) => applyIntake(ctx, { kind: 'caller_speech', text }, CONFIG, { ...OPTIONS, callerTurn: turn });
  /** A tow at an address with the vehicle named: what is wrong with it is asked on turn 1. */
  const CIVIC: IntakeOperation = { kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street', vehicleMake: 'Honda', vehicleModel: 'Civic' } };
  const askedWhatIsWrong = () => run(fresh(), [CIVIC, 1]);

  it('closes what is wrong with the vehicle on "I don\'t know", and the same result asks the next detail', () => {
    const asked = askedWhatIsWrong();
    expect(state(asked.last).nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(state(asked.last).topic).toBe('condition');

    const unsure = heard(asked.context, 2, "I don't know.");
    expect(unsure.context.callerUnsure).toEqual(['vehicleCondition']);
    expect(state(unsure).nextAction).toBe('ASK_VEHICLE_MOVABLE');
    expect(state(unsure).topic).toBe('movable');
    expect(state(unsure).ask).toContain('Say it like: "Does it roll and steer, or is it stuck where it is?"');
    expect(state(unsure).doNotAsk).toContain('condition');
    expect(state(unsure).tookFromWords).toEqual(['the caller is not sure of vehicleCondition: not asked again']);
    expect(unsure.output.tookFromWords).toEqual(state(unsure).tookFromWords);
    expect(unsure.plan.because).toContain('vehicleCondition: the caller said they are not sure: not asked again, left for the towing team');
    // The question they answered was put once, and is not counted again; the next is put for the first time.
    expect(unsure.context.asked).toEqual({ ASK_VEHICLE_CONDITION: { count: 1, turn: 1 }, ASK_VEHICLE_MOVABLE: { count: 1, turn: 2 } });
    expect(state(unsure)).not.toHaveProperty('putBefore');
    // Still missing, as far as the lead goes, and never asked for again.
    expect(state(unsure).missing).toContain('vehicleCondition');
    for (const turn of [3, 4, 5, 6]) expect(state(run(unsure.context, [{ kind: 'state' }, turn]).last).nextAction).not.toBe('ASK_VEHICLE_CONDITION');
  });

  it('takes it from whichever reading of the turn says it, and from a line that names what they do not know', () => {
    const second = heard(askedWhatIsWrong().context, 2, 'Adult now.', "I don't know.");
    expect(second.context.callerUnsure).toEqual(['vehicleCondition']);
    const named = heard(askedWhatIsWrong().context, 2, "I'm not sure what's wrong with it.");
    expect(named.context.callerUnsure).toEqual(['vehicleCondition']);
    expect(state(named).nextAction).toBe('ASK_VEHICLE_MOVABLE');
  });

  it('counts nothing twice when the same line arrives again as the caller\'s speech on that turn', () => {
    const unsure = heard(askedWhatIsWrong().context, 2, "I don't know.");
    // Closing a question counts nothing: the turn is marked as read only by the two readers that count.
    expect(unsure.context.wordsReadOn).toBeUndefined();
    const again = line(unsure.context, 2, "I don't know.");
    expect(again.context.callerUnsure).toEqual(['vehicleCondition']);
    expect(again.context.asked).toEqual(unsure.context.asked);
    expect(state(again)).not.toHaveProperty('tookFromWords');

    // The vehicle question keeps its own count of "I don't know": one for one turn, however often the turn is read.
    const vehicle = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: '123 Main Street' } }, 1]);
    const notKnown = heard(vehicle.context, 2, "I'm not sure.");
    expect(notKnown.context.vehicleNotKnown).toBe(1);
    expect(heard(notKnown.context, 2, "I'm not sure.").context.vehicleNotKnown).toBe(1);
    expect(line(notKnown.context, 2, "I'm not sure.").context.vehicleNotKnown).toBe(1);
    // A turn later it is another answer.
    expect(line(run(notKnown.context, [{ kind: 'state' }, 3]).context, 3, "No, I don't know.").context.vehicleNotKnown).toBe(2);
  });

  it('reads the line when it comes as speech first, and then not again with the state', () => {
    const asked = askedWhatIsWrong();
    const spoken = line(asked.context, 2, "I don't know.");
    expect(spoken.context.callerUnsure).toEqual(['vehicleCondition']);
    const read = heard(spoken.context, 2, "I don't know.");
    expect(read.context.callerUnsure).toEqual(['vehicleCondition']);
    expect(state(read).nextAction).toBe('ASK_VEHICLE_MOVABLE');
  });

  it('closes only the question on the table, and only a line that says nothing else', () => {
    // A detail in it: the model saves that, and nothing is closed.
    for (const said of ["I don't know, it's not starting.", "Not sure, but it's making a noise."]) {
      const went = heard(askedWhatIsWrong().context, 2, said);
      expect(went.context.callerUnsure, said).toBeUndefined();
      expect(state(went).nextAction, said).toBe('ASK_VEHICLE_CONDITION');
    }
    // Two turns after the question, it answers something else.
    const later = heard(run(askedWhatIsWrong().context, [{ kind: 'state' }, 2]).context, 4, "I don't know.");
    expect(later.context.callerUnsure).toBeUndefined();
    // The year has its own rule (asked once), and so has the number: neither is one of these.
    const everythingBut = run(fresh(), [{ ...everything, vehicleYear: undefined } as IntakeOperation, 1]);
    expect(state(everythingBut.last).nextAction).toBe('ASK_VEHICLE_YEAR');
    expect(heard(everythingBut.context, 2, "I don't know.").context.callerUnsure).toBeUndefined();
  });

  it.each<[string, IntakeOperation | null, string, string, string]>([
    ['what help they need', null, 'ASK_SERVICE_TYPE', 'serviceType', "I don't know what's going on with the car."],
    ['where they are', { kind: 'update', slots: { serviceType: 'tow' } }, 'ASK_LOCATION', 'location', "I don't know where I am."],
    [
      'whether it can move',
      { kind: 'update', slots: { serviceType: 'jump start', location: '123 Main Street', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'making a noise' } },
      'ASK_VEHICLE_MOVABLE',
      'vehicleMovable',
      "I'm not sure.",
    ],
  ])('closes %s the same way', (_what, saved, action, id, said) => {
    const asked = saved ? run(fresh(), [saved, 1]) : run(fresh(), [{ kind: 'state' }, 1]);
    expect(state(asked.last).nextAction).toBe(action);
    const unsure = heard(asked.context, 2, said);
    expect(unsure.context.callerUnsure).toEqual([id]);
    expect(state(unsure).nextAction).not.toBe(action);
  });

  it('says on the lead, and in the reason for a callback, that the caller was asked and did not know', () => {
    const unsure = heard(askedWhatIsWrong().context, 2, "I don't know.");
    expect(buildLeadNotes(unsure.context)).toContain('Caller unsure: what is wrong with the vehicle.');
    // Not said of a call where nobody said so.
    expect(buildLeadNotes(askedWhatIsWrong().context) ?? '').not.toContain('Caller unsure');

    // The call ends with no reason of its own given: the callback says what is still needed, and that this was asked.
    const over = run(unsure.context, { kind: 'end' });
    const reasons = over.effects.flatMap((effect) => (effect.type === 'CREATE_CALLBACK' ? [effect.reason] : []));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('what is wrong with the vehicle (asked: caller unsure)');
  });

  describe('"What did I just say?", "I already told you."', () => {
    it('uses up the asks of the question on the table, so the plan in the same result is the next thing missing', () => {
      for (const said of ['What did I just say?', 'I already told you.', 'Why are you asking me that again?']) {
        const asked = askedWhatIsWrong();
        const told = heard(asked.context, 2, said);
        expect(told.context.asked?.ASK_VEHICLE_CONDITION, said).toEqual({ count: MAX_ASKS, turn: 1 });
        expect(state(told).nextAction, said).toBe('ASK_VEHICLE_MOVABLE');
        expect(state(told).tookFromWords, said).toEqual(['the caller says they answered already: not asked again']);
        expect(told.plan.because, said).toContain(`vehicleCondition asked ${MAX_ASKS} times without an answer: left for the towing team`);
        // Not "caller unsure": they did not say that.
        expect(told.context.callerUnsure, said).toBeUndefined();
        for (const turn of [3, 4, 5]) expect(state(run(told.context, [{ kind: 'state' }, turn]).last).nextAction, said).not.toBe('ASK_VEHICLE_CONDITION');
      }
    });

    it('takes more of a location as declined', () => {
      const street = run(fresh(), [{ kind: 'update', slots: { serviceType: 'tow', location: 'downtown' } }, 1]);
      expect(state(street.last).nextAction).toBe('ASK_LOCATION_DETAIL');
      const told = heard(street.context, 2, 'I already told you.');
      expect(told.context.locationDetailAttempts).toBe(2);
      expect(state(told).nextAction).toBe('ASK_VEHICLE');
    });

    it('closes nothing when no question was put on the turn before', () => {
      const told = heard(fresh(), 1, 'I already told you.');
      expect(told.context.asked).toEqual({ ASK_SERVICE_TYPE: { count: 1, turn: 1 } });
      expect(state(told)).not.toHaveProperty('tookFromWords');
    });
  });

  describe('a question put again because the caller asked something of their own (real calls ae4aa49a, 116f03e7)', () => {
    const THEIRS = 'How much is this going to cost?';

    it('is not counted as an ask, and is put in the next words: the second sample, then words of the model\'s own', () => {
      const asked = askedWhatIsWrong();
      expect(state(asked.last).ask).toContain(`Say it like: "What's wrong with it?"`);

      const once = heard(asked.context, 2, THEIRS);
      expect(state(once).nextAction).toBe('ASK_VEHICLE_CONDITION');
      // The count stays, the turn it was last put on moves, and the caller has now heard it once before.
      expect(once.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 1, turn: 2 });
      expect(once.context.talkedOver).toEqual({ ASK_VEHICLE_CONDITION: 1 });
      expect(state(once).putBefore).toBe(1);
      expect(state(once).ask).toContain(`Say it like: "What happened to it: a flat, won't start, an accident? A rough idea is fine."`);
      expect(once.plan.because[0]).toBe('vehicleCondition missing, asked 1/2 already');

      const twice = heard(once.context, 3, THEIRS);
      expect(twice.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 1, turn: 3 });
      expect(twice.context.talkedOver).toEqual({ ASK_VEHICLE_CONDITION: 2 });
      expect(state(twice).putBefore).toBe(2);
      // Both samples have been said to them: no line to say, and told to word it afresh.
      expect(state(twice).ask).not.toContain('Say it like:');
      expect(state(twice).ask).toMatch(/Put it in new, shorter words of your own: never the words you've already used for it on this call\.$/);
      expect(twice.plan).not.toHaveProperty('ifAnswered');
    });

    it('is counted again past the limit, and then given up like any other', () => {
      let ctx = askedWhatIsWrong().context;
      for (let turn = 2; turn < 2 + UNCOUNTED_LIMIT; turn += 1) ctx = heard(ctx, turn, THEIRS).context;
      expect(ctx.asked?.ASK_VEHICLE_CONDITION?.count).toBe(1);

      const counted = heard(ctx, 2 + UNCOUNTED_LIMIT, THEIRS);
      expect(counted.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 2, turn: 2 + UNCOUNTED_LIMIT });
      expect(counted.context.talkedOver).toEqual({ ASK_VEHICLE_CONDITION: UNCOUNTED_LIMIT });
      expect(state(counted).ask).not.toContain('Say it like:');
      expect(state(heard(counted.context, 3 + UNCOUNTED_LIMIT, THEIRS)).nextAction).toBe('ASK_VEHICLE_MOVABLE');
    });

    it('counts once a turn, however often the turn\'s state is read', () => {
      const once = heard(askedWhatIsWrong().context, 2, THEIRS);
      const again = heard(once.context, 2, THEIRS);
      expect(again.context.talkedOver).toEqual({ ASK_VEHICLE_CONDITION: 1 });
      expect(again.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 1, turn: 2 });
      expect(state(again).ask).toBe(state(once).ask);
    });

    it('is counted for an answer that was no use, for "What?", and for a question they are hearing for the first time', () => {
      // No answer in it, and nothing of their own asked: an ask like any other.
      const noUse = heard(askedWhatIsWrong().context, 2, 'Yeah, okay.');
      expect(noUse.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 2, turn: 2 });
      expect(noUse.context.talkedOver).toBeUndefined();
      // "What?" has its own rule and its own count (`notCaught`).
      const what = heard(askedWhatIsWrong().context, 2, 'What?');
      expect(what.context.talkedOver).toBeUndefined();
      expect(what.context.notCaught).toEqual({ ASK_VEHICLE_CONDITION: 1 });
      expect(what.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: 1, turn: 2 });
      // The first time a question is put is an ask, whatever they said before it.
      const first = heard(fresh(), 1, THEIRS);
      expect(first.context.asked?.ASK_SERVICE_TYPE).toEqual({ count: 1, turn: 1 });
      expect(first.context.talkedOver).toBeUndefined();
    });
  });

  it('asks a detail twice and gives it up, with no last ask of it before the read-back', () => {
    // What is wrong is asked on turns 1 and 2 and never answered; everything after it is.
    let call = run(askedWhatIsWrong().context, [{ kind: 'state' }, 2]);
    expect(state(call.last).ask).toContain(`Say it like: "What happened to it: a flat, won't start, an accident? A rough idea is fine."`);
    call = run(call.context, [{ kind: 'state' }, 3]);
    expect(state(call.last).nextAction).toBe('ASK_VEHICLE_MOVABLE');
    call = run(call.context, [{ kind: 'update', slots: { vehicleMovable: false } }, 3]);
    expect(state(call.last).nextAction).toBe('ASK_CUSTOMER_NAME');
    call = run(call.context, [{ kind: 'state' }, 4], [{ kind: 'update', slots: { customerName: 'Sarah' }, vehicleYear: '2016' }, 4]);
    // The caller has answered two questions since: the next thing is the number, not what is wrong once more.
    expect(state(call.last).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    call = run(call.context, [{ kind: 'state' }, 5], [{ kind: 'update', slots: {}, callerIdConfirmed: true }, 5]);
    expect(state(call.last).nextAction).toBe('CONFIRM_DETAILS');
    expect(call.context.asked?.ASK_VEHICLE_CONDITION).toEqual({ count: MAX_ASKS, turn: 2 });
    expect(call.effects.concat(run(askedWhatIsWrong().context, [{ kind: 'state' }, 2]).effects).some((effect) => JSON.stringify(effect).includes('one last'))).toBe(false);
  });
});

describe('a turn nothing is saved from, and danger read rather than matched (10 December 2026, real call 2eb47190)', () => {
  const angry = "What the fuck do you mean by that? You haven't even asked me what's wrong. Crash or a tow or something.";
  const options = { defaultRegionPrefix: '+1', emergencyNumber: '911', callerTurn: 1, cascade: true };
  it('as before, the words alone save a detail and raise the safety check', () => {
    const said = applyIntake(fresh(), { kind: 'caller_speech', text: angry }, CONFIG, options);
    expect(said.context.safety?.hazard).toBe('an accident');
  });
  it('with noDetails nothing is read from the line, and no hazard', () => {
    const said = applyIntake(fresh(), { kind: 'caller_speech', text: angry }, CONFIG, { ...options, noDetails: true, dangerRead: true });
    expect(said.context.safety?.hazard ?? null).toBeNull();
    expect(said.context.values.vehicleMovable).toBeUndefined();
    expect(said.context.values.serviceType).toBeUndefined();
    const state = applyIntake(said.context, { kind: 'state' }, CONFIG, { ...options, callerSaid: angry, noDetails: true, dangerRead: true });
    expect(state.context.safety?.hazard ?? null).toBeNull();
  });
  it('with dangerRead a single word raises nothing, and a judgment of the line does', () => {
    const line = 'I think I crashed my diet today, anyway my car will not start.';
    const said = applyIntake(fresh(), { kind: 'caller_speech', text: line }, CONFIG, { ...options, dangerRead: true });
    expect(said.context.safety?.hazard ?? null).toBeNull();
    const real = 'I hit a pole and my son is in the car.';
    const heard = applyIntake(fresh(), { kind: 'caller_speech', text: real }, CONFIG, { ...options, dangerRead: true });
    const judged = applyIntake(heard.context, { kind: 'judgment', text: real, judgments: { risk: { text: real, danger: 0.95, hazard: 'accident', hazardProbability: 0.95, urgent: null } } }, CONFIG, { ...options, dangerRead: true });
    expect(judged.context.safety?.hazard).toBe('an accident');
  });
  it('the greeting is a hearing of what they need, not an ask: it is asked twice more', () => {
    let ctx = applyIntake(fresh(), { kind: 'question_heard', topics: ['service'], greeting: true }, CONFIG, { ...options, callerTurn: 0, countAsksWhenHeard: true }).context;
    ctx = applyIntake(ctx, { kind: 'question_heard', topics: ['service'] }, CONFIG, { ...options, callerTurn: 1, countAsksWhenHeard: true }).context;
    const plan = applyIntake(ctx, { kind: 'state' }, CONFIG, { ...options, callerTurn: 2, countAsksWhenHeard: true });
    expect((plan.output.state as { nextAction: string }).nextAction).toBe('ASK_SERVICE_TYPE');
  });
});

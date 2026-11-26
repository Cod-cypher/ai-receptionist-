import { describe, expect, it, vi } from 'vitest';

import { REALTIME_TOOLS, TOOL, createToolExecutor, toIntakeOperation } from './realtime-tools';

describe('realtime tools', () => {
  it('never let the model choose a business, tenant or call', () => {
    const schemas = JSON.stringify(REALTIME_TOOLS.map((t) => t.parameters)).toLowerCase();
    expect(schemas).not.toMatch(/businessid|tenant|callid/);
  });

  it('bind every operation to the session\'s own call and caller turn, whatever the arguments say', async () => {
    const applyIntakeOperation = vi.fn().mockResolvedValue({ output: {}, ended: false, outcome: null, plan: null });
    const execute = createToolExecutor({
      callSession: { applyIntakeOperation },
      businessId: 'biz-1',
      callId: 'call-1',
      callerTurn: () => 3,
    });

    await execute(TOOL.UPDATE, JSON.stringify({ businessId: 'biz-2', callId: 'call-9', customerName: 'Mike' }));

    expect(applyIntakeOperation).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'update', slots: { customerName: 'Mike' }, callerIdConfirmed: null },
      { callerTurn: 3 },
    );
  });

  it('keep only provided fields, so null never overwrites a saved value', () => {
    expect(
      toIntakeOperation(TOOL.UPDATE, JSON.stringify({ customerName: null, location: '  ', vehicleType: 'semi', vehicleMovable: 'no' })),
    ).toEqual({ kind: 'update', slots: { vehicleType: 'semi', vehicleMovable: false }, callerIdConfirmed: null });
  });

  it('pass on which fields were inferred or unsure, keeping only real field names', () => {
    expect(
      toIntakeOperation(
        TOOL.UPDATE,
        JSON.stringify({ vehicleMake: 'Ford', vehicleModel: 'Mustang', inferredFields: ['vehicleMake', 'nonsense'], unsureFields: ['vehicleMovable'] }),
      ),
    ).toEqual({
      kind: 'update',
      slots: { vehicleMake: 'Ford', vehicleModel: 'Mustang' },
      callerIdConfirmed: null,
      inferred: ['vehicleMake'],
      unsure: ['vehicleMovable'],
    });
  });

  it('take the year of the vehicle in a field of its own, as text or as a number', () => {
    // Not one of the saved values: the backend keeps it with the call (`ConversationContext.vehicleYear`).
    expect(toIntakeOperation(TOOL.UPDATE, JSON.stringify({ vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleYear: '2016' }))).toEqual({
      kind: 'update',
      slots: { vehicleMake: 'Honda', vehicleModel: 'Civic' },
      callerIdConfirmed: null,
      vehicleYear: '2016',
    });
    expect(toIntakeOperation(TOOL.UPDATE, JSON.stringify({ vehicleYear: 2016 }))).toMatchObject({ slots: {}, vehicleYear: '2016' });
    expect(toIntakeOperation(TOOL.UPDATE, JSON.stringify({ slots: { vehicleYear: ' 2016 ' } }))).toMatchObject({ vehicleYear: '2016' });
    // Left out, null or blank: no year on the operation.
    for (const args of [{}, { vehicleYear: null }, { vehicleYear: '  ' }]) expect(toIntakeOperation(TOOL.UPDATE, JSON.stringify(args))).not.toHaveProperty('vehicleYear');

    const properties = REALTIME_TOOLS.find((t) => t.name === TOOL.UPDATE)!.parameters.properties as unknown as Record<string, { description: string }>;
    expect(properties.vehicleYear!.description).toContain('four digits');
    // Real call 61fb40a9: the model was told to send the year with the model, and "Sonata 2016" was read back.
    expect(properties.vehicleModel!.description).toContain('the year goes in vehicleYear');
    expect(properties.vehicleModel!.description).not.toContain('Sonata 2016');
  });

  it('ask for the caller\'s exact wording of the problem, in US spelling', () => {
    const update = REALTIME_TOOLS.find((t) => t.name === TOOL.UPDATE)!;
    const condition = (update.parameters.properties as unknown as Record<string, { description: string }>).vehicleCondition!.description;
    expect(condition).toContain('blowout');
    expect(condition).not.toMatch(/tyre/);
  });

  it('accept fields nested under "slots" as well as flat', () => {
    expect(toIntakeOperation(TOOL.UPDATE, JSON.stringify({ slots: { location: 'I-95' } }))).toMatchObject({
      slots: { location: 'I-95' },
    });
  });

  it('treat anything but an explicit true as an unconfirmed completion', () => {
    expect(toIntakeOperation(TOOL.COMPLETE, '{"callerConfirmed":"maybe"}')).toEqual({ kind: 'complete', callerConfirmed: false });
    expect(toIntakeOperation(TOOL.COMPLETE, '{"callerConfirmed":"yes"}')).toEqual({ kind: 'complete', callerConfirmed: true });
  });

  it('return an error result, not an exception, for bad JSON or an unknown tool', async () => {
    const applyIntakeOperation = vi.fn();
    const execute = createToolExecutor({ callSession: { applyIntakeOperation }, businessId: 'b', callId: 'c' });

    expect((await execute(TOOL.UPDATE, '{not json')).output.error).toBeDefined();
    expect((await execute('dispatch_truck', '{}')).output.error).toBeDefined();
    expect((await execute(TOOL.BUSINESS, '{}')).output.error).toBeDefined();
    expect(applyIntakeOperation).not.toHaveBeenCalled();
  });
});

/**
 * A save or a confirmation the model makes on a turn two settled transcripts
 * disagree on. The model heard the caller; nothing else bears it out.
 */
describe('a save on a turn two transcripts disagree on', () => {
  const bound = (disputed: { fields: string[]; answer: boolean } | null) => {
    const applyIntakeOperation = vi.fn().mockResolvedValue({ output: {}, ended: false, outcome: null, plan: null });
    const asked: Array<Readonly<Record<string, unknown>>> = [];
    const execute = createToolExecutor({
      callSession: { applyIntakeOperation },
      businessId: 'biz-1',
      callId: 'call-1',
      callerTurn: () => 4,
      disputed: (slots) => {
        asked.push(slots);
        return disputed;
      },
    });
    const sent = () => applyIntakeOperation.mock.calls.at(-1)![2] as Record<string, unknown>;
    return { execute, sent, asked };
  };

  it('keeps the details in dispute as not clearly heard, and the rest as said', async () => {
    const { execute, sent, asked } = bound({ fields: ['location'], answer: false });
    await execute(TOOL.UPDATE, JSON.stringify({ location: '5532 Big River Drive', customerName: 'Jacob' }));

    expect(asked).toEqual([{ location: '5532 Big River Drive', customerName: 'Jacob' }]);
    expect(sent()).toEqual({ kind: 'update', slots: { location: '5532 Big River Drive', customerName: 'Jacob' }, callerIdConfirmed: null, unsure: ['location'] });
  });

  it('adds to what the model itself was unsure of, and names nothing twice', async () => {
    const { execute, sent } = bound({ fields: ['location', 'customerName'], answer: false });
    await execute(TOOL.UPDATE, JSON.stringify({ location: '5532 Big River Drive', customerName: 'Jacob', unsureFields: ['customerName'] }));
    expect(sent().unsure).toEqual(['customerName', 'location']);
  });

  it('does not take a yes or a no to the number that only one transcript has', async () => {
    const { execute, sent } = bound({ fields: [], answer: true });
    await execute(TOOL.UPDATE, JSON.stringify({ callerIdConfirmed: true }));
    expect(sent()).toEqual({ kind: 'update', slots: {}, callerIdConfirmed: null });
  });

  it('marks a yes to the read-back as disputed, so it is asked for again', async () => {
    const { execute, sent } = bound({ fields: [], answer: true });
    await execute(TOOL.COMPLETE, JSON.stringify({ callerConfirmed: true }));
    expect(sent()).toEqual({ kind: 'complete', callerConfirmed: true, disputed: true });
  });

  it('leaves a save as it is on a turn that is not in dispute, or disputed only in what was not saved', async () => {
    const none = bound(null);
    await none.execute(TOOL.UPDATE, JSON.stringify({ location: '5532 Big River Drive', callerIdConfirmed: true }));
    expect(none.sent()).toEqual({ kind: 'update', slots: { location: '5532 Big River Drive' }, callerIdConfirmed: true });

    const elsewhere = bound({ fields: [], answer: false });
    await elsewhere.execute(TOOL.UPDATE, JSON.stringify({ customerName: 'Jacob' }));
    expect(elsewhere.sent()).toEqual({ kind: 'update', slots: { customerName: 'Jacob' }, callerIdConfirmed: null });
    await elsewhere.execute(TOOL.COMPLETE, JSON.stringify({ callerConfirmed: true }));
    expect(elsewhere.sent()).toEqual({ kind: 'complete', callerConfirmed: true });
  });
});

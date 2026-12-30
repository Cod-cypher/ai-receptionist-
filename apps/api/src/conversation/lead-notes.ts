/**
 * The notes a tow operator reads on a lead, composed in code from what the
 * call established — urgency, safety, and how much to trust each detail.
 *
 * Before this, a highway blowout with "I need it immediately" arrived as
 * "Notes: None", indistinguishable from a driveway jump start.
 */

import { REQUIREMENTS_BY_ID, SLOT_DEFS, type SlotKey } from '@towai/shared';

import { assessLocation } from './location';
import { ASKED_NOTE } from './ready-answers';
import { ROADSIDE_HAZARD } from './risk';
import type { ConversationContext } from './types';

/** Each detail a caller can say they do not know, as the towing team reads it. */
const UNSURE_OF: Readonly<Record<string, string>> = {
  serviceType: 'what help they need',
  location: 'where they are',
  vehicle: 'what they are driving',
  vehicleCondition: 'what is wrong with the vehicle',
  vehicleMovable: 'whether it can move',
  customerName: 'their name',
};

const show = (value: unknown) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value));

export function buildLeadNotes(ctx: ConversationContext): string | null {
  const notes: string[] = [];

  if (ctx.urgency?.level === 'high') notes.push(`URGENT: ${ctx.urgency.reasons.join('; ')}.`);

  // Only the realtime pipeline reads the details back and records where each
  // came from. A lead made because the call ended first looked, on a real
  // call, exactly as trustworthy as one the caller had confirmed.
  if (ctx.fieldSources !== undefined && !ctx.detailsConfirmed) {
    const why = ctx.escalationReason ? ` (${ctx.escalationReason.replace(/\.$/, '')})` : '';
    const readBack = (ctx.asked?.['CONFIRM_DETAILS']?.count ?? 0) > 0;
    notes.push(
      readBack
        ? `NOT CONFIRMED: these details were read back, but the caller did not confirm them${why}. Check them when you call.`
        : `NOT CONFIRMED: the call ended before these details were read back to the caller${why}. Check them when you call.`,
    );
    if (ctx.values.customerPhone && !ctx.phoneConfirmed && !ctx.callerIdRefused) {
      notes.push('Callback number is the one they called from; the caller did not confirm it is the best one.');
    }
  }
  // Said plainly, whether the details were confirmed or not (cascade path only).
  if (ctx.callerIdRefused && !ctx.phoneConfirmed) {
    notes.push(`NO CALLBACK NUMBER CONFIRMED: the caller said the number they called from${ctx.values.customerPhone ? ` (${ctx.values.customerPhone})` : ''} is not the best one, and no other number came through.`);
  }
  if (ctx.safety?.hazard && ctx.safety.hazard !== ROADSIDE_HAZARD) {
    notes.push(
      `Safety: caller may be at risk (${ctx.safety.hazard}); emergency advice ${ctx.safety.issuedAtTurn !== null ? 'was given' : 'was NOT given'}.`,
    );
  }

  // Asked, and the caller did not know: nothing was missed, and asking again when you call may get the same answer.
  const unsure = (ctx.callerUnsure ?? []).filter((id) => !REQUIREMENTS_BY_ID[id].isSatisfied(ctx.values));
  if (unsure.length > 0) notes.push(`Caller unsure: ${unsure.map((id) => UNSURE_OF[id] ?? id).join(', ')}.`);

  // What the receptionist told the caller the team would do.
  for (const asked of ctx.callerAsked ?? []) notes.push(ASKED_NOTE[asked]);

  for (const [key, source] of Object.entries(ctx.fieldSources ?? {}) as Array<[SlotKey, string]>) {
    const value = ctx.values[key];
    if (value === undefined) continue;
    if (source === 'inferred') notes.push(`${SLOT_DEFS[key].label} "${show(value)}" was inferred, not said by the caller.`);
    if (source === 'unsure') notes.push(`${SLOT_DEFS[key].label} "${show(value)}" was not clearly heard; please confirm.`);
  }

  // Only the realtime pipeline asks for location detail; other pipelines'
  // leads keep their notes exactly as before.
  if (ctx.locationDetailAttempts !== undefined && assessLocation(ctx).status === 'partial') {
    const which = assessLocation(ctx).which;
    notes.push(which ? `LOCATION NOT FOUND YET: which ${which} is not known, no street or town was given. Ask when you call.` : 'Location is approximate: the caller could not give an exit, mile marker or landmark.');
  }

  if (ctx.spare !== undefined) notes.push(ctx.spare ? 'Has a spare tire.' : 'No usable spare tire.');
  if (ctx.fuelKind) notes.push(`Fuel: ${ctx.fuelKind}.`);
  if (ctx.asked?.ASK_DESTINATION && !ctx.values.destination) notes.push('Where to tow it: asked, the caller had no place in mind.');

  // The lead has no column for the year: this line is where the towing team reads it.
  if (ctx.vehicleYear) notes.push(`Vehicle year: ${ctx.vehicleYear}.`);

  if (ctx.values.additionalNotes) notes.push(ctx.values.additionalNotes);

  // Where each detail came from: the caller turn and their words (the cascade pipeline keeps these; no other does).
  for (const [key, heard] of Object.entries(ctx.fieldEvidence ?? {}) as Array<[SlotKey, { turn: number; words: string }]>) {
    if (ctx.values[key] === undefined) continue;
    notes.push(`${SLOT_DEFS[key].label} "${show(ctx.values[key])}": caller turn ${heard.turn}, "${heard.words}".`);
  }
  return notes.length > 0 ? notes.join('\n') : null;
}

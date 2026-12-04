/**
 * A call journal (`CALL_JOURNAL_DIR/<callId>-<startedAt>.jsonl`) read back as the call it records: its transcript (the
 * caller's lines as saved, the receptionist's as spoken), the caller ID, what was saved turn by turn, and how it ended.
 * For the end-of-call pass run over past calls (`end-of-call.cli.ts`) and for making tests of real calls
 * (`call-to-test.ts`).
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { digitsSaid } from './phone-words';
import type { TranscriptLine } from './end-of-call';

export interface JournalCall {
  /** The first part of the call's id, as the reports name it (the journal's file name starts with it). */
  callId: string;
  startedAt: number | null;
  callerId: string | null;
  lines: TranscriptLine[];
  /** The last saved values the journal shows (`state.collected`), with the vehicle's year. */
  saved: Record<string, unknown>;
  /** The saved number is the caller ID: the caller never said its last four figures. */
  callerIdFromCaller: boolean;
  /** lead_created, callback_created, abandoned, ...; null if the journal never shows one. */
  outcome: string | null;
}

interface Entry {
  dir?: string;
  source?: string;
  name?: string;
  data?: Record<string, unknown>;
}

export function readJournalCall(file: string): JournalCall {
  const lines: TranscriptLine[] = [];
  let saved: Record<string, unknown> = {};
  let outcome: string | null = null;
  let callerId: string | null = null;
  let startedAt: number | null = null;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(raw) as Entry;
    } catch {
      continue;
    }
    const data = entry.data ?? {};
    if (startedAt === null && typeof data.startedAt === 'number') startedAt = data.startedAt;
    if (entry.name === 'start' && callerId === null) {
      const params = (data.start as { customParameters?: Record<string, unknown> } | undefined)?.customParameters ?? (data.customParameters as Record<string, unknown> | undefined);
      if (typeof params?.callerNumber === 'string') callerId = params.callerNumber;
    }
    if (entry.dir === 'out' && entry.name === 'callSession.applyIntakeOperation') {
      const op = (data.args as { op?: { kind?: string; text?: unknown } } | undefined)?.op;
      if (op?.kind === 'caller_speech' && typeof op.text === 'string' && op.text.trim()) lines.push({ who: 'caller', text: op.text.trim() });
    }
    if (entry.dir === 'out' && entry.name === 'callSession.appendAiTranscriptLine') {
      const text = (data.args as { text?: unknown } | undefined)?.text;
      if (typeof text === 'string' && text.trim()) lines.push({ who: 'receptionist', text: text.trim() });
    }
    if (entry.dir === 'in' && entry.source === 'result' && entry.name === 'callSession.applyIntakeOperation') {
      const value = data.value as { outcome?: unknown; output?: { state?: { collected?: Record<string, unknown>; vehicleYear?: unknown } } } | undefined;
      const state = value?.output?.state;
      if (state?.collected) saved = { ...state.collected, ...(typeof state.vehicleYear === 'string' ? { vehicleYear: state.vehicleYear } : {}) };
      if (typeof value?.outcome === 'string') outcome = value.outcome;
    }
    if (entry.dir === 'in' && entry.source === 'result' && entry.name === 'callSession.handleEvent') {
      const value = data.value as { outcome?: unknown } | undefined;
      if (typeof value?.outcome === 'string') outcome = value.outcome;
    }
  }
  const phone = typeof saved.customerPhone === 'string' ? saved.customerPhone.replace(/\D/g, '') : '';
  const said = digitsSaid(lines.filter((line) => line.who === 'caller').map((line) => line.text).join(' '));
  const callerIdFromCaller = phone.length >= 4 && callerId !== null && callerId.replace(/\D/g, '').endsWith(phone.slice(-10)) && !said.includes(phone.slice(-4));
  return { callId: basename(file).split('-')[0]!, startedAt, callerId, lines, saved, callerIdFromCaller, outcome };
}

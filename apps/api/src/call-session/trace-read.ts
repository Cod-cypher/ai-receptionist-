/**
 * Reads one call from the database as the trace is made of it: the call, its
 * transcript lines, and every event of it in order. Read-only. Used by
 * `call:trace`, which prints it, and by `call:audio`, which writes it beside
 * the call's audio.
 */

import { Client } from 'pg';

import type { TraceCall, TraceEvent, TraceTranscriptLine } from './trace-format';

export interface CallTrace {
  call: TraceCall;
  transcript: TraceTranscriptLine[];
  events: TraceEvent[];
}

/**
 * `call`: a call's id, or `latest`. `business`: for a connection as the app
 * role, which sees no business until told which. Null when there is no such
 * call.
 */
export async function readTrace(url: string, call: string, business?: string): Promise<CallTrace | null> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    if (business) await client.query(`SELECT set_config('app.business_id', $1, false)`, [business]);

    const callRows =
      call === 'latest'
        ? await client.query(`SELECT id, from_number, started_at, duration_seconds, outcome, final_state, error FROM calls ORDER BY started_at DESC LIMIT 1`)
        : await client.query(`SELECT id, from_number, started_at, duration_seconds, outcome, final_state, error FROM calls WHERE id = $1`, [call]);
    const row = callRows.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const found: TraceCall = {
      id: String(row.id),
      fromNumber: row.from_number as string | null,
      startedAt: row.started_at as Date | null,
      durationSeconds: row.duration_seconds as number | null,
      outcome: row.outcome as string | null,
      finalState: row.final_state as string | null,
      error: row.error as string | null,
    };

    const transcript: TraceTranscriptLine[] = (
      await client.query(`SELECT turn_index, speaker, text, created_at FROM transcripts WHERE call_id = $1 ORDER BY turn_index`, [found.id])
    ).rows.map((r: Record<string, unknown>) => ({
      turnIndex: Number(r.turn_index),
      speaker: String(r.speaker),
      text: String(r.text),
      createdAt: r.created_at as Date,
    }));
    const events: TraceEvent[] = (
      await client.query(`SELECT sequence, type, payload, created_at FROM call_events WHERE call_id = $1 ORDER BY sequence`, [found.id])
    ).rows.map((r: Record<string, unknown>) => ({
      sequence: Number(r.sequence),
      type: String(r.type),
      payload: (r.payload as Record<string, unknown> | null) ?? null,
      createdAt: r.created_at as Date,
    }));
    return { call: found, transcript, events };
  } finally {
    await client.end();
  }
}

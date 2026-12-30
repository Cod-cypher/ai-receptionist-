/**
 * A call's event trail as something a person can read: one or a few lines
 * per event, grouped by the caller turn they belong to. Shared by
 * `npm run call:trace` (a real call, from the database) and
 * `npm run realtime:explain` (a scenario, from the eval harness).
 *
 * Pure: no database, no Nest. Unknown event types still print, as key=value.
 */

import { stageLine, type Stages } from '../integrations/cascade/stages';

export interface TraceEvent {
  sequence: number;
  type: string;
  payload: Record<string, unknown> | null;
  createdAt?: Date | string;
}

export interface TraceTranscriptLine {
  turnIndex: number;
  speaker: string;
  text: string;
  createdAt: Date | string;
}

/** What became of a reply made ahead of time for a turn. */
function predictedReply(said: unknown): string[] {
  if (!said || typeof said !== 'object') return [];
  const e = said as Record<string, unknown>;
  if (e.outcome === 'released' && e.early) return [`predicted reply SAID EARLY, before the turn's reply was decided, and kept: asked for ${String(e.aheadMs)}ms before that`];
  if (e.outcome === 'released') return [`predicted reply SAID: asked for ${String(e.aheadMs)}ms before the turn's reply was wanted (${String(e.phase)} by then)`];
  if (e.early) return [`predicted reply said early and STOPPED: ${String(e.reason ?? 'no reason given')}`];
  return [`predicted reply thrown away: ${String(e.reason ?? 'no reason given')} (${String(e.phase)})`];
}

/** What the gateway's own end-of-turn detector had said of a turn (shadow mode: nothing was done with it). */
function ownDetector(said: unknown): string[] {
  if (!said || typeof said !== 'object') return [];
  const e = said as Record<string, unknown>;
  const wentOn = typeof e.wentOnAfterMs === 'number' ? `; they had gone on after ${e.wentOnAfterMs}ms of an earlier quiet` : '';
  return [`own detector: ${String(e.band)} after ${String(e.quietMs)}ms of quiet, ${String(e.beforeMs)}ms before OpenAI (words: ${String(e.shape)}${wentOn})`];
}

export interface TraceCall {
  id: string;
  fromNumber?: string | null;
  startedAt?: Date | string | null;
  durationSeconds?: number | null;
  outcome?: string | null;
  finalState?: string | null;
  error?: string | null;
}

export interface FormatOptions {
  /** Print the notes given to the model in full, rather than their first line. */
  notes?: boolean;
}

const INDENT = '      ';

/** At most `max` characters, on one line. */
export function clip(value: unknown, max = 300): string {
  const text = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const str = (value: unknown) => (value === undefined || value === null ? '' : String(value));
const list = (value: unknown) => (Array.isArray(value) ? value.map(str) : []);
/** What a reply asked for with the caller's words replaced. */
const SUPERSEDED: Record<string, string> = {
  asked: 'replaces the reply already asked for',
  started: 'replaces the reply under way, unheard',
  empty: 'the reply before it said nothing',
};
/** How loud the caller came through against the level that counted as their voice, when recorded. */
const loudness = (p: Record<string, unknown>) =>
  p.loudestRms !== undefined ? `; loudest ${str(p.loudestRms)}, voice from ${str(p.minVoicedRms)}` : '';

function keyValues(payload: Record<string, unknown>): string {
  return Object.entries(payload)
    .filter(([key]) => key !== 'turn')
    .map(([key, value]) => `${key}=${clip(value, 120)}`)
    .join(' ');
}

/** One event, as one or more lines without a trailing newline. */
export function formatEvent(type: string, payload: Record<string, unknown> | null, options: FormatOptions = {}): string {
  const p = payload ?? {};
  switch (type) {
    case 'CUSTOMER_SPEECH': {
      // The second transcript of the turn, where there was one and it reads differently: both are kept, and neither is the fact.
      const heard = (p.heard ?? null) as { openai?: unknown; live?: unknown; liveFinal?: unknown; liveConfidence?: unknown; placedBy?: unknown; disputed?: unknown } | null;
      // The line kept is the live transcriber's (AI_REALTIME_TRANSCRIPT=deepgram): the other reading is the session's own.
      if (heard && typeof heard.openai === 'string' && heard.openai !== p.transcript) {
        return `Caller: "${str(p.transcript)}"\n    ${heard.disputed ? 'DISPUTED: ' : ''}the session's transcriber had "${heard.openai}" (the line kept is the live transcriber's)`;
      }
      const differs = heard && typeof heard.live === 'string' && heard.live !== p.transcript;
      const how = heard ? [heard.liveFinal ? 'settled' : 'running text', typeof heard.liveConfidence === 'number' ? `its confidence ${heard.liveConfidence.toFixed(2)}` : '', heard.placedBy === 'audio' ? 'placed by audio position' : 'placed by arrival'].filter(Boolean).join(', ') : '';
      const second = differs ? `
    ${heard.disputed ? 'DISPUTED: ' : ''}the live transcriber had "${str(heard.live)}" (${how})` : '';
      return `Caller: "${str(p.transcript)}"${second}`;
    }

    case 'AI_RESPONSE': {
      const who = p.ack ? 'Receptionist (recorded ack for a silent save)' : p.filler ? 'Receptionist (filler)' : p.greeting ? 'Receptionist (greeting)' : 'Receptionist';
      const why = p.filler || p.greeting ? '' : p.inReplyTo ? ` (reply to: ${str(p.inReplyTo)})` : '';
      const stopped = p.stopped ? ` [${str(p.stopped)}; heard ~"${str(p.heard)}", ${str(p.heardMs)}ms of ${str(p.audioMs)}ms]` : '';
      // What the caller waited for the first reply to their turn.
      const wait =
        typeof p.afterLastSoundMs === 'number'
          ? ` [began ${p.afterLastSoundMs}ms after their last sound]`
          : typeof p.afterTurnMs === 'number'
            ? ` [sent ${p.afterTurnMs}ms after their turn ended]`
            : '';
      return `${who}: "${str(p.text)}"${stopped}${why}${wait}`;
    }

    case 'NEXT_ACTION': {
      const because = list(p.because);
      const lines = [`→ NEXT: ${str(p.action)} (after ${str(p.after)}) because ${because[0] ?? 'no reason recorded'}`];
      for (const reason of because.slice(1)) lines.push(`${INDENT}· ${reason}`);
      const waits = list(p.doNotAsk);
      if (waits.length > 0) lines.push(`${INDENT}· must wait: ${waits.join(', ')}`);
      return lines.join('\n');
    }

    case 'TOOL_CALL':
      return [
        `tool ${str(p.kind)}${p.understood === false ? ' (NOT UNDERSTOOD)' : ''} ${clip(p.args, 400)}`,
        `${INDENT}-> ${clip(p.output, 600)}`,
      ].join('\n');

    case 'JUDGMENT': {
      const found = list(p.found);
      return `judge ${str(p.about)} "${clip(p.text, 120)}" in ${str(p.ms)}ms: ${found.length > 0 ? found.join('; ') : 'nothing came back, the rules decided alone'}`;
    }

    case 'RISK_ASSESSED': {
      const parts = [`risk: urgency ${str(p.urgency)}`];
      const added = list(p.reasonsAdded);
      if (added.length > 0) parts.push(`because ${added.join(', ')}`);
      if (p.hazard) parts.push(`hazard "${str(p.hazard)}" found by ${str(p.foundBy)}`);
      return parts.join('; ');
    }

    case 'MODEL_NOTE': {
      const text = str(p.text);
      const head = `note to model (${str(p.kind)}${p.pinned ? ', pinned' : ''}${p.action ? `, ${str(p.action)}` : ''})`;
      const body = options.notes ? text.split('\n') : [clip(text.split('\n')[0], 160), `(${text.split('\n').length} lines; --notes for all)`];
      const lines = [`${head}:`, ...body.map((line) => `${INDENT}| ${line}`)];
      if (options.notes && Array.isArray(p.toolOutputs) && p.toolOutputs.length > 0) {
        lines.push(`${INDENT}| tool outputs: ${clip(p.toolOutputs, 800)}`);
      }
      return lines.join('\n');
    }

    case 'REPLY_REQUESTED': {
      // The caller's words the reply was asked for with, once known, and what it replaced.
      const replaced = p.superseded ? `; ${SUPERSEDED[str(p.superseded)] ?? `replaces ${str(p.superseded)}`}` : '';
      // Two transcribers read the turn differently: the reply was told both, and to go by what the model heard.
      const second = p.other !== undefined ? `; the transcripts disagree, the other has "${clip(p.other, 200)}"` : '';
      const said = p.said !== undefined ? ` "${clip(p.said, 200)}" (${str(p.kind)}${p.live ? ', from the live transcriber' : ''}${second}${replaced})` : '';
      const waited = typeof p.waitedMs === 'number' ? ` [held ${p.waitedMs}ms for the words]` : '';
      const endpoint = typeof p.endpointMs === 'number' ? ` [turn ended ${p.endpointMs}ms after their last sound]` : '';
      return `reply asked for: ${str(p.reason)}${said}${endpoint}${waited}${p.instructions ? ` "${clip(p.instructions, 200)}"` : ''}`;
    }

    case 'ACTION_DEVIATION':
      // Not stopped: the next question, asked in a reply that did not save the answer to this one.
      if (p.unsaved) return `NOT SAVED: asked the next question (${str(p.asked)}) while ${str(p.required)} was required, and saved nothing: "${str(p.question)}"`;
      return `STOPPED (${p.redirected ? 'redirected' : 'logged only'}): asked about ${str(p.asked)} while ${str(p.required)} was required: "${str(p.question)}"${p.heard !== undefined && p.heard !== null ? `; heard ~"${str(p.heard)}"` : ''}`;

    case 'GUARDRAIL_TRIPPED':
      return `STOPPED by guardrail (${list(p.violations).join(', ')}, attempt ${str(p.attempt)}): "${str(p.suppressed)}"${p.heard !== undefined ? `; heard ~"${str(p.heard)}"` : ''}`;

    case 'AI_INTERRUPTED':
      return `caller took the floor after ${str(p.heardMs)}ms of the reply${p.heard !== undefined ? ` (heard ~"${str(p.heard)}")` : ''}${p.via ? `; decided by ${str(p.via)}, ${str(p.voicedMs)}ms voiced${loudness(p)}` : ''}`;

    case 'HOLD_RESUMED':
      // A sound too short to pause for: the reply was never stopped.
      if (p.playedThrough) {
        return `caller made a brief sound: the reply played through it (${str(p.voicedMs)}ms voiced; decided by ${str(p.via)}${loudness(p)})`;
      }
      // `holdMs` runs from the onset of the sound; the gap in the reply began when playback stopped.
      // Held back for a sound on the line that OpenAI never took for speech: no turn came of it, and the reply was said.
      if (p.unconfirmed) {
        return `a sound on the caller's side as the reply began, which OpenAI did not take for speech: the reply was held ${str(p.pausedMs ?? p.holdMs)}ms and then said (${str(p.voicedMs)}ms voiced; decided by ${str(p.via)}${loudness(p)})`;
      }
      return `caller spoke briefly: paused ${str(p.pausedMs ?? p.holdMs)}ms and carried on (${str(p.voicedMs)}ms voiced; decided by ${str(p.via)}${loudness(p)})`;

    case 'TALKED_OVER':
      return `TALKED OVER the caller: the reply carried on while OpenAI heard them speak for ${str(p.spokenMs)}ms (${str(p.voicedMs)}ms voiced after the pause${loudness(p)})`;

    case 'OVERLAP_DECIDED':
      // Not said over anything: a sound of thinking on a turn of its own, left unanswered.
      if (p.hesitation) return `caller is still thinking: "${str(p.said)}" → no reply, waiting for them to go on`;
      if (p.noise) return 'a turn with no words in it: neither transcriber made anything out → no reply, taken for a noise';
      // A sentence broken off on a turn of its own: the reply is held a moment.
      if (p.unfinished) return `caller broke off mid-sentence: "${str(p.said)}" → given ${str(p.waitMs)}ms to go on before being asked to`;
      // An answer held a moment in case there is more of it (AI_REALTIME_PATIENCE_MS), or a name being spelled.
      if (p.patience) return `caller answered a question people think over: "${str(p.said)}" → given ${str(p.waitMs)}ms to go on before the reply`;
      if (p.spelling) return `caller is spelling their name: "${str(p.said)}" → given ${str(p.waitMs)}ms to go on before the reply`;
      return `said over the receptionist: "${str(p.said)}" → ${str(p.decision)} (${str(p.by)}${p.answers !== undefined && p.answers !== null ? `, answers ${str(p.answers)}` : ''}${p.why ? `: ${str(p.why)}` : ''})`;

    case 'TRANSCRIPT_DROPPED':
      // Not dropped whole: what the transcriber wrote in another script was taken out.
      if (p.reason === 'script') {
        return `transcriber wrote "${str(p.text)}" in another script: ${p.kept ? `kept "${str(p.kept)}"` : 'nothing kept, the line is not in the transcript'}`;
      }
      // A word one transcriber wrote for a sound too short to hold one, and the other heard nothing in.
      if (p.reason === 'noise') return `a blip of sound the transcriber wrote as "${str(p.text)}": taken for a noise, the line is not in the transcript`;
      return `caller line not in the transcript: ${str(p.reason)}${p.text ? ` "${str(p.text)}"` : ''}`;

    case 'FIELD_EXTRACTED':
      return `saved ${str(p.field)} = ${clip(p.value, 120)}${p.source ? ` (${str(p.source)})` : ''}`;

    case 'FIELD_CORRECTED':
      return `changed ${str(p.field)}: ${clip(p.from, 80)} → ${clip(p.to, 80)}${p.source ? ` (${str(p.source)})` : ''}`;

    case 'FIELD_REJECTED':
      // With what was sent, where the backend kept it: a note dropped as only the caller's answer says which.
      return `rejected ${str(p.field)}${p.value !== undefined ? ` "${clip(p.value, 80)}"` : ''}: ${str(p.reason)}`;

    case 'CONFIRMATION_REJECTED':
      return `confirmation refused (${str(p.kind)}): ${str(p.reason)}`;

    case 'CONFIRMATION_JUDGED':
      return `YES TAKEN by the backend (${str(p.kind)}): "${str(p.text)}" confirms ${str(p.confirms)}, corrects ${str(p.corrects)}; the model had not saved it`;

    case 'TURN_TIMING': {
      // The cascade path's own stages, from the caller's last sound.
      if (p.pipeline === 'cascade' && p.fromLastSoundMs) {
        const broke = (Array.isArray(p.broke) ? (p.broke as Array<Record<string, unknown>>) : []).map((one) => ` | BROKE: ${str(one.layer)}, ${str(one.what)}`).join('');
        return `timing: ${stageLine(p.fromLastSoundMs as Stages)}${broke}`;
      }
      // Where the turn's wait went, stage by stage; each reply is timed from the end of the caller's turn.
      const replies = (Array.isArray(p.replies) ? (p.replies as Array<Record<string, unknown>>) : []).map((reply, i) => {
        const audio = typeof reply.audioMs === 'number' ? `audio after ${reply.audioMs}ms` : 'no audio';
        const tools = typeof reply.toolsMs === 'number' ? `, tools ${reply.toolsMs}ms` : '';
        return `reply ${i + 1} (${str(reply.reason)}) asked at ${str(reply.askedMs)}ms, ${audio}${tools}`;
      });
      const from = p.sinceLastSound ? 'their last sound' : 'their turn ended';
      const parts = [
        ...(typeof p.endedMs === 'number' ? [`turn ended ${p.endedMs}ms after their last sound`] : []),
        ...(typeof p.stateMs === 'number' ? [`state ${p.stateMs}ms`] : []),
        ...(typeof p.wordsMs === 'number' ? [`held ${p.wordsMs}ms for their words`] : []),
        ...replies,
        ...(typeof p.ackMs === 'number' ? [`recorded ack at ${p.ackMs}ms`] : []),
        ...(typeof p.voiceMs === 'number'
          ? [`own voice ${p.voiceMs}ms after ${from}${typeof p.lastReplyMs === 'number' && p.lastReplyMs !== p.voiceMs ? `, last reply ${p.lastReplyMs}ms` : ''}`]
          : ['nothing said']),
        ...(typeof p.fillers === 'number' && p.fillers > 0 ? [`${p.fillers} filler${p.fillers === 1 ? '' : 's'}`] : []),
        ...ownDetector(p.endpoint),
        ...predictedReply(p.prediction),
      ];
      return `timing: ${parts.join(' | ')}`;
    }

    case 'CALL_ENDED':
      return `CALL ENDED: ${str(p.outcome)}${p.reason ? `; ${str(p.reason)}` : ''}${p.endedBy ? `; ended by ${str(p.endedBy)}` : ''}${p.goodbyeHeard === false ? '; goodbye not heard' : ''}`;

    default: {
      const rest = keyValues(p);
      return `${type}${rest ? ` ${clip(rest, 300)}` : ''}`;
    }
  }
}

export interface TimelineOptions extends FormatOptions {
  /** Only these event types. */
  only?: readonly string[];
}

/**
 * A whole call: a header, then its events grouped under the caller turn
 * they belong to, in the order they were recorded within each turn. A call
 * recorded before the trail existed has no reply events: its transcript is
 * interleaved with its events by time instead.
 */
export function renderTimeline(call: TraceCall, transcript: TraceTranscriptLine[], events: TraceEvent[], options: TimelineOptions = {}): string {
  const out: string[] = [];
  const started = call.startedAt ? localTime(call.startedAt) : 'unknown';
  out.push(`Call ${call.id}`);
  out.push(
    `  from ${call.fromNumber ?? 'unknown'} · started ${started} · ${call.durationSeconds ?? '?'}s · outcome ${call.outcome ?? 'none'} · ended in ${call.finalState ?? 'unknown'}${call.error ? ` · error: ${call.error}` : ''}`,
  );
  const shown = (type: string) => !options.only || options.only.includes(type);
  const sorted = [...events].sort((a, b) => a.sequence - b.sequence);

  if (!sorted.some((e) => e.type === 'AI_RESPONSE')) {
    out.push('  (recorded before replies were traced: transcript and events interleaved by time)', '');
    const rows = [
      ...transcript.map((line) => ({
        at: new Date(line.createdAt).getTime(),
        order: 0,
        text: `${line.speaker === 'ai' ? 'Receptionist' : 'Caller'}: "${line.text}"`,
        type: 'TRANSCRIPT',
      })),
      ...sorted.map((e) => ({ at: e.createdAt ? new Date(e.createdAt).getTime() : 0, order: 1, text: formatEvent(e.type, e.payload, options), type: e.type })),
    ]
      .filter((row) => row.type === 'TRANSCRIPT' || (row.type !== 'CUSTOMER_SPEECH' && shown(row.type)))
      .sort((a, b) => a.at - b.at || a.order - b.order);
    for (const row of rows) out.push(indent(row.text, '  '));
    return out.join('\n');
  }

  // Events without a turn belong with the one before them.
  let current = 0;
  const groups = new Map<number, TraceEvent[]>();
  for (const event of sorted) {
    const turn = typeof event.payload?.turn === 'number' ? event.payload.turn : current;
    current = turn;
    if (!groups.has(turn)) groups.set(turn, []);
    groups.get(turn)!.push(event);
  }
  for (const turn of [...groups.keys()].sort((a, b) => a - b)) {
    const lines = groups.get(turn)!.filter((e) => shown(e.type));
    if (lines.length === 0) continue;
    out.push('', turn === 0 ? 'Before the caller spoke' : `Turn ${turn}`);
    for (const event of lines) out.push(indent(formatEvent(event.type, event.payload, options), '  '));
  }
  return out.join('\n');
}

function indent(text: string, by: string): string {
  return text
    .split('\n')
    .map((line) => by + line)
    .join('\n');
}

/**
 * A moment as this machine's clock shows it: "2026-11-26 05:37:45 (local time)". A call is looked for by when it was
 * made, and the time in UTC is hours away from that (on a real call, 7a0baa79, five).
 */
export function localTime(at: Date | string | number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} (local time)`;
}

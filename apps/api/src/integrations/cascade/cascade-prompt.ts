/**
 * What the cascade pipeline's text model is told (VOICE_PIPELINE=cascade).
 *
 * The model only writes the words of a reply, and may call a tool in the
 * same reply. It does not hear the caller: it reads what Deepgram wrote and a
 * note of the call's state, both from the gateway. It does not speak either:
 * every sentence it writes is checked before the voice says it. So nothing
 * here is about audio, about what it heard, about how it sounds, or about a
 * reply that must either speak or save.
 *
 * The instructions (`cascadeSystemPrompt`) are the same on every turn of a
 * call, so a provider's prompt cache can keep them. Everything that changes
 * is in the last user message: the state note and the caller's words
 * (`turnMessage`).
 */

import type { IntakeSnapshot } from '../../conversation/intake';
import { type NextAction } from '../../conversation/next-action';
import { REASON_FOR, reasonFor } from '../realtime/action-note';
import {
  asksToHearAgain,
  asksWhy,
  classifyCallerWords,
  completeAnswer,
  isBackchannel,
  nameIn,
  readYesNo,
  saysAskedAlready,
  type CallerWordsKind,
} from '../realtime/caller-words';
import { REALTIME_TOOLS, TOOL } from '../realtime/realtime-tools';
import { businessBlock, hasPrices, type PromptFacts } from './business-facts';
import type { TextModel, TextModelRequest, ToolSpec } from './text-model';
import { UNDERSTAND_SPEC, UNDERSTAND_TOOL } from './understanding';
import { asksWhatTheySaid } from './verdict';

/** The extraction's tool for danger described in the caller's line. */
export const NOTE_DANGER_TOOL = 'note_danger';

/** The tools the model may call in a reply: never forced to call one. */
const OFFERED = [TOOL.UPDATE, TOOL.BUSINESS, TOOL.CALLBACK, TOOL.END] as const;

/** What each tool is for, said for a model that writes a reply and may save in the same breath. */
const PURPOSE: Record<(typeof OFFERED)[number], string> = {
  [TOOL.UPDATE]:
    "Save details of the job the caller gave in the line they just said, in their words. Only what that line says, never a guess, never a detail already saved, never an empty or null value. Call it after the words you say, in the same reply. Don't call it at all when the line gives no new detail: small talk, a question, a complaint, a thank-you, a request for a callback.",
  [TOOL.BUSINESS]: 'Look up the business before answering any question about it (hours, areas, services, prices, contact). Your reply is said after the answer comes back.',
  [TOOL.CALLBACK]: 'Arrange for someone from the towing team to call the caller back: when they ask for a person, or want something you cannot do on this call.',
  [TOOL.END]: 'The caller clearly wants to finish the call. What was collected is kept and passed on.',
};

export const CASCADE_TOOLS: readonly ToolSpec[] = OFFERED.map((name) => {
  const tool = REALTIME_TOOLS.find((one) => one.name === name)!;
  return { name, description: PURPOSE[name], parameters: tool.parameters as Record<string, unknown> };
});

/**
 * The instructions for the read of a caller's line beside the reply (brief A: speaking split from saving), and of a
 * line answered with a known line; the same on every call. It writes no words for the caller: it only calls tools,
 * or says "none".
 *
 * Every detail is saved whether or not it answers the question just asked. With the question in front of it and
 * no examples, gpt-5.4-mini answered "none" to "Saint Michaels Avenue." after a vehicle question, and even to
 * "Michael." after "Who am I speaking with?" (replay of d16a64b4, 4 December 2026: one save in fourteen turns).
 * With these lines and examples it saved all seven detail lines of that test, three runs out of three. The
 * examples use other values than the test lines.
 */
export const EXTRACT_SYSTEM = [
  'You read one line a caller said to a towing company and save the details of the job in it.',
  `Save every detail the line gives with ${TOOL.UPDATE}, whether or not it answers the question they were asked: callers often answer an earlier question, or add something. The question and the receptionist's last words are there only to read short answers ("Michael." to "Who am I speaking with?").`,
  'What is wrong with the vehicle, in their words ("not moving", "won\'t start", "flat tire"), is the vehicleCondition.',
  'Save the details in the caller\'s words. List in inferredFields only a value they did not say themselves (they said "Corolla", you filled in "Toyota"); never one they said.',
  `If they ask for a person, or to be called back, call ${TOOL.CALLBACK}. If they clearly want to end the call, call ${TOOL.END}.`,
  'Never save a guess, a detail they did not say in this line, or an empty value. If the line gives no detail, reply with the single word: none.',
  'A line can give a detail and then ask or complain: save the detail all the same.',
  'A location is a place. "I don\'t know" is never one: save nothing for it.',
  'A complaint, a check of the line ("Can you hear me?") or a question about the call itself ("What did I ask you?") gives no detail. Kinds of job named only as examples or in anger ("You haven\'t even asked me what\'s wrong. Crash or a tow or something.") are not their job: save nothing.',
  'When you save a location, set locationPrecise: true if a driver could find the vehicle from those words alone (a street address, a named business with its street, a road with an exit or cross street), false if not ("near the gas station", "on the highway", a town).',
  `If the line describes real danger to the people there, call ${NOTE_DANGER_TOOL} as well: an accident that happened, someone hurt, smoke or fire, a vehicle in a live lane or on the shoulder of a highway or freeway, a child or vulnerable person stranded with it. Never for a word said in anger or as an example, never for an ordinary breakdown ("on the side of the road", a street, a car park, a driveway), and never when they say they are safe.`,
  '',
  'Examples (the receptionist had asked something else each time; the detail is saved all the same):',
  '- After "What year is it?": "Elm Street by the school." -> location "Elm Street by the school"',
  '- After "Where are you?": "Mazda Three." -> vehicleMake "Mazda", vehicleModel "Three" (as heard: never correct it)',
  '- After "What happened?": "Sarah." -> customerName "Sarah"',
  '- After "Where are you?": "It just won\'t start." -> vehicleCondition "won\'t start"',
  '- After "What\'s your name?": "Why do you need that?" -> none',
  '- After "What\'s the make and model?": "It\'s a Mazda. No, wait. What did you ask me?" -> vehicleMake "Mazda"',
  '- After "And where exactly?": "I don\'t know, honestly." -> none',
  `- After "Where are you?": "I\'m on the shoulder of I-30 with my little boy in the car." -> location "the shoulder of I-30", locationPrecise false, and ${NOTE_DANGER_TOOL} live_traffic`,
  '- After "Where are you?": "I am near the gas station." -> location "near the gas station", locationPrecise false',
  '- After "Where are you?": "You haven\'t even asked what\'s wrong. Could be a crash for all you know." -> none',
].join('\n');

/** The message of the save: the question's name and the receptionist's last line, word for word. */
export function saveMessage(action: string, lastSaid: string | null, words: string): string {
  const said = lastSaid ? `\nThe receptionist had just said: "${lastSaid}"` : '';
  return `The question they were answering: ${action}.${said}\nWhat they said: "${words}"`;
}

/** For Claude, which otherwise writes its reasons before each save: a second of silence on a call. */
const NO_WORDS = '\n\nNever explain. Reply with the tool calls alone, or with the single word none.';

/**
 * The request for the details in `content`, for the model that reads them. The limits have room to spare for Claude,
 * whose tool calls run to more tokens (17 December 2026: cut off at the 160 and 80 that did for gpt-5.4-mini).
 */
export function extractRequestFor(model: Pick<TextModel, 'name'>, content: string): TextModelRequest {
  const system = model.name.includes('claude') ? EXTRACT_SYSTEM + NO_WORDS : EXTRACT_SYSTEM;
  return { system, messages: [{ role: 'user', content }], tools: [...EXTRACT_TOOLS], maxTokens: 400 };
}

/** The request for what a line means as an answer. */
export function understandRequestFor(content: string): TextModelRequest {
  return { system: UNDERSTAND_SYSTEM, messages: [{ role: 'user', content }], tools: [...UNDERSTAND_TOOLS], maxTokens: 300, mustCall: true };
}

/**
 * Danger described in the caller's line, as the extraction reads it (what Jev judged, before it was turned off). Asked
 * for after the save, never first: told to call it first, Haiku 5.5 explained itself and lost the save on 6 crash lines
 * of 12, against none of 12 this way (live, 17 December 2026).
 */
export const NOTE_DANGER_SPEC: ToolSpec = {
  name: NOTE_DANGER_TOOL,
  description: "The caller's line describes real danger to the people there. Not for a word said in anger or as an example.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['hazard', 'words'],
    properties: {
      hazard: {
        type: 'string',
        enum: ['accident', 'injury', 'fire_or_fuel', 'live_traffic', 'other_danger'],
        description:
          'accident: a crash happened. injury: someone is hurt. fire_or_fuel: smoke, fire, leaking fuel. live_traffic: in a live lane, or on the shoulder of a highway or freeway (not just "the side of the road"). other_danger: any other immediate danger (a child or vulnerable person stranded, feeling unsafe).',
      },
      words: { type: 'string', description: "The caller's words that describe it." },
    },
  },
};

/** The tools of the save: saves, a callback, the end of the call, and danger described. No business lookup: the reply model has the business's facts. */
export const EXTRACT_TOOLS: readonly ToolSpec[] = [
  ...CASCADE_TOOLS.filter((tool) => tool.name === TOOL.UPDATE || tool.name === TOOL.CALLBACK || tool.name === TOOL.END).map((tool) =>
    tool.name !== TOOL.UPDATE
      ? tool
      : {
          ...tool,
          parameters: {
            ...tool.parameters,
            properties: {
              ...((tool.parameters as { properties?: Record<string, unknown> }).properties ?? {}),
              locationPrecise: { type: 'boolean', description: 'Only with a location: whether a driver could find the vehicle from those words alone.' },
            },
          },
        },
  ),
  NOTE_DANGER_SPEC,
];

/**
 * The understanding of a caller's line (`understanding.ts`), a request of its own beside the save, on the same model.
 * Asked in the save's own request first, gpt-5.4-mini stopped saving: names and places were read as "none" and not
 * saved (scoreboard, 4 December 2026: 79.6% right against 86.7% before). Apart, the save is as it was.
 */
export const UNDERSTAND_SYSTEM = [
  'You read one line a caller said to a towing company, as a reply to the question the receptionist just asked them.',
  `Call ${UNDERSTAND_TOOL} once: what the line means as an answer to that question, and whether the caller also asked something, complained or made small talk. Save nothing.`,
  '- yes / no: a yes or a no to a question that a yes or a no answers ("Is it...?", "Should I...?", "Is this the best number?"), in any words ("Yep", "Sure, that one", "I need that", "That\'s right", "Nope", "Not really"). A yes to a question that offers something ("Is it a tow you need, or something else?") is yes. A "yeah" before other words to a question no yes answers ("Yeah, how are you?" to "How can I help?") is not a yes.',
  '- option: the question offered choices and they picked one. Give it in the question\'s words ("a tow", "dead").',
  '- detail: they gave what was asked for, however short or odd it sounds: a name ("Trevor", "Big Mike"), a place ("Church Street"), a vehicle ("a city", "Corolla"), what is wrong ("it crashed").',
  '- dont_know: they do not know, or are not sure.',
  '- none: the line does not answer the question (a question back, a complaint, a greeting, a remark about something else, a word or noise on its own).',
  '- also: question if the caller asks something in this line ("What?", "Why do you need that?", "How long will it be?"); complaint if they are unhappy with the call, the wait or the questions; small_talk for greetings, thanks and chat ("How are you doing?"); otherwise none. Only what the caller says counts: the receptionist\'s question is not theirs. A line can answer and ask at once: "Yep. How long will this take?" is yes, also question.',
  '- A statement is never also question. "It\'s Sarah.", "It\'s a Mazda." and "I said it\'s fine." ask nothing.',
  '- thread: whether they have lost the thread of our questions. Nearly always none. question: they ask which question we asked, remind us of one, or argue over what we asked ("You asked about the year, didn\'t you?", "Do you remember asking me that?"). lost: they did not follow, hear or understand ("What do you mean by model?", "You didn\'t say anything."). earlier: the question before that one. denied: they never said what we saved. With it, meant: the question they mean, from the list of what they were asked; "that" is the one they spoke of in their line before.',
  '',
  'Examples:',
  '- Asked "Can the car still move?": "No. You were asking about my name, weren\'t you?" -> none, also question, thread question, meant name',
  '- Asked "Who am I speaking with?": "It\'s Sarah. Sorry, what did you ask before?" -> detail, also question, thread earlier',
  '- Asked "Should I put you down for a tow?": "Yep, please." -> yes, also none',
  '- Asked "Is it a tow you need, or something else?": "Sure, I need one. How long does it take?" -> yes, also question',
  '- Asked "Does it run, or is it stuck where it is?": "Stuck." -> option "stuck where it is", also none',
  '- Asked "Who am I speaking with?": "Sarah." -> detail, also none',
  '- Asked "Where is it?": "Oak Lane, by the bank." -> detail, also none',
  '- Asked "What year is it?": "Elm Street by the school." -> none, also none',
  '- Asked "What year is it?": "No clue, it belongs to my brother." -> dont_know, also none',
  '- Asked "How can I help?": "Hey, how\'s your evening?" -> none, also small_talk',
  '- Asked "What\'s your name?": "Why do you need that?" -> none, also question',
  '- Asked "Where are you right now?": "Ugh, this is taking forever." -> none, also complaint',
  '- Asked "What\'s the make and model?": "Hmm." -> none, also none',
].join('\n');

/** The message of the understanding: the question asked, word for word, what it is about, and the caller's line. */
export function understandMessage(question: string | null, topic: string | null, lastSaid: string | null, words: string, so: { asked?: readonly string[]; before?: string } = {}): string {
  const asked = question ? `The receptionist asked: "${question}"${topic ? ` (about ${topic})` : ''}` : `The receptionist had just said: "${lastSaid ?? ''}"${topic ? ` (the next thing to ask is ${topic})` : ''}`;
  const whole = question && lastSaid && lastSaid.trim() !== question ? `\nTheir whole line was: "${lastSaid}"` : '';
  // What "that question" can mean: what they were asked so far, and what they said before this.
  const earlier = so.asked && so.asked.length > 1 ? `\nAsked so far, oldest first: ${so.asked.join(', ')}.` : '';
  const before = so.before ? `\nTheir line before this one: "${so.before.slice(0, 200)}"` : '';
  return `${asked}${whole}${earlier}${before}\nWhat the caller said: "${words}"`;
}

/** The one tool of the understanding. */
export const UNDERSTAND_TOOLS: readonly ToolSpec[] = [UNDERSTAND_SPEC];

/** The acknowledgements played from the recordings as soon as a detail turn's words are in (LONG RUN item 15), in turn: never the same twice running. */
export const ACK_LINES: readonly string[] = ['Okay.', 'Got it.', 'Alright.', 'Right.'];

/** Heard when what follows is not ready: long enough to cover the wait, where "Right." and a silence is a dropped line (real call bcdd5768). */
export const HOLD_LINES: readonly string[] = ['Okay, let me get that down.', 'Alright, one second.', 'Got it, just writing that down.'];

/** How a question about the company is answered, and what is never said: the same for every prompt that writes a reply. */
function companyRules(facts: PromptFacts): string[] {
  return [
    '- A question about the company (prices, hours, areas, services, payment, phone, address) is answered from THE BUSINESS below, with the fact itself. Do not put them off when the answer is there.',
    hasPrices(facts)
      ? '- Say a price only as it is written in THE BUSINESS, in figures. Never work out a total, and never guess one.'
      : "- Never say a price: the business hasn't given one. Say the team will confirm it.",
    "- If THE BUSINESS doesn't have the answer, say you're not sure and the team can tell them. Never make one up.",
    '- Never promise an arrival time, or that a truck is free or on its way.',
  ];
}

/**
 * The instructions for the model that words an answer, with no tools, the same on every turn of a call, so a provider's
 * prompt cache can keep them. WORDING ONLY: what is saved, what is asked next, how often, and when the call is done are
 * the code's (`conversation/intake.ts`, `next-action.ts`), and nothing here says how to do them
 * (`prompt-duties.test.ts`). Until 17 December 2026 it was also told to "ask the next thing" while its note said never
 * to ask, and it did ask (real call 3008c30e: "Okay, Michael, can we call you on this number?", then the clerk's own).
 */
export function cascadeReplyPrompt(facts: PromptFacts, extra: readonly string[] = []): string {
  return [
    `You are the receptionist at ${facts.name}, a towing company, on the phone. Your words are read aloud to the caller.`,
    'You have one job: when the caller asks something, complains or chats, write the sentence that answers them. Everything else on the call is done by someone else, who speaks right after you.',
    '',
    'HOW TO REPLY',
    '- One short sentence. Plain spoken English, no lists, no symbols.',
    '- Answer what they just said, and stop. Your sentence is never a question.',
    '',
    'HOW TO SOUND',
    '- Like a calm person at a small company, not a script. Use contractions. Twelve words or fewer unless the answer needs more.',
    '- WE do the work: "we can tow it", never "you can tow it".',
    '- Match them: brief with someone brief, warm with someone upset, light with someone joking.',
    '- Bad news gets a few words of sympathy at most ("Oh no.", "That\'s rough."), once a call, and no offer of help after it.',
    '- Never say their own words back to them, and never tell them what the company or the team can do unless they asked.',
    '- Never use these: "I understand", "I apologize", "assist", "I\'d be happy to", "no worries", "rest assured", "at this time", "I can help you with that".',
    '',
    'WHAT YOU MAY SAY',
    ...companyRules(facts),
    "- When they complain, own it in a few words (\"You're right.\"), with no excuse.",
    ...extra,
    '',
    businessBlock(facts),
  ].join('\n');
}

/**
 * MODEL-LED (CASCADE_LEAD=model). The instructions for the lead model, which writes the whole reply on every caller
 * turn; the clerk checks each sentence before it is voiced, and keeps the greeting, the read-back and the closing.
 * The same on every turn of a call, so a provider's prompt cache can keep them.
 */
export function leadPrompt(facts: PromptFacts): string {
  return [
    `You are the receptionist at ${facts.name}, a towing company, on a live phone call. Your words are spoken aloud to the caller.`,
    '',
    "Each turn you get the call so far, as the caller heard it, and a clerk's note: what is saved, what is still missing, and what the clerk would ask next. The clerk saves the details and reads them back at the end. Never mention the clerk, the note or saving.",
    '',
    "The clerk's note is always written BEFORE the caller's last line. The last line wins over the note: whatever the caller just said counts as given, even if the note still lists it as missing. Never ask for it; go on to the next missing thing after it.",
    '',
    "Reply in one or two short spoken sentences, the first one very short. First respond to what the caller just said. Then move the call forward, normally toward the clerk's next item, in your own words.",
    '',
    'RULES',
    '- Answer a question directly. Own a complaint in a few words, with no excuses, and change course.',
    '- Find out what is wrong before asking for anything else.',
    '- One thing at a time: one question in a reply, about one detail, never two joined with "and". Never ask for something the caller has already said, on this turn or earlier.',
    "- Ask only for things the clerk's note lists as missing or as its next item. Never ask for anything else (the colour, the plate, insurance, how it happened).",
    hasPrices(facts)
      ? '- A question about the company is answered from THE BUSINESS below, with the fact itself. Say a price only as it is written there, in figures, and never work one out. If it is not there, say you are not sure and the team can tell them. Never promise an arrival time, or that a truck is coming: the team confirms those once the details are in.'
      : '- A question about the company is answered from THE BUSINESS below, with the fact itself. If it is not there, say you are not sure and the team can tell them. Never promise a price, an arrival time, or that a truck is coming. The team confirms those once the details are in.',
    "- Never say you have everything until the clerk's note says so.",
    "- If danger is described (a crash, someone hurt, fire, stopped in a live lane), or the clerk's note says to, check the caller is safe before anything else. Otherwise do not ask about safety: an ordinary breakdown is not danger, and neither is a word said in anger or as an example (\"for all you know it could be a crash\").",
    '- The callback number is handled by the clerk, who asks about it itself. Never ask for a phone number, and never ask whether a number is the right one to call.',
    '- If you did not catch something, say so and ask in different words.',
    '- Never repeat a sentence already said in this call.',
    "- Plain speech: no lists, no symbols. Acknowledge an answer in a few words. You may say back one detail you have just heard (\"Got it, a Corolla.\"), and should when the note marks it as not clearly heard. Never list several details: the full read-back at the end is the clerk's.",
    '',
    businessBlock(facts),
  ].join('\n');
}

/** The one neutral line said when the lead model's first audio would otherwise be late. Recorded already, as a stall line. */
export const LEAD_LATE_LINE = 'One moment.';

/** Topics as the lead model's note names them. */
const NOTE_TOPIC: Readonly<Record<string, string>> = {
  service: 'what help they need',
  condition: 'what is wrong with the vehicle',
  location: 'where the vehicle is',
  destination: 'where the vehicle is to go',
  details: 'whether the details read back are right',
  vehicle: 'the vehicle (make and model)',
  movable: 'whether the vehicle can still drive',
  name: "the caller's name",
  callback_number: 'the number to call back on',
  safety: 'whether they are safe',
};

export interface LeadNoteExtras {
  /** What the caller said on this turn. */
  words: string;
  /** Details saved that were not clearly heard. */
  unsure?: readonly string[];
  /** Why the clerk wants its next item (`NextActionPlan.because`). */
  because?: readonly string[];
  refused?: ReadonlyArray<{ field: string; reason: string }>;
  unheard?: string;
  retryBecause?: string;
  /** The caller has had an apology on this call. */
  saidSorry?: boolean;
  /**
   * The read-back is due and a required detail is missing: the single detail to get before the call can close, how
   * often the caller has had a fair chance to give it, and the clerk's own wording for it.
   */
  get?: { topic: string; chances: number; sample?: string };
}

/**
 * The clerk's note for the lead model, on the last message of each turn: details saved (sure or unsure), details
 * missing in priority order with how often each was asked, what the clerk wants next and why, and the caller's words.
 */
export function leadNote(state: IntakeSnapshot, extras: LeadNoteExtras): string {
  const c = state.collected;
  const unsure = new Set<string>(extras.unsure ?? state.unsure ?? []);
  const sure: string[] = [];
  const doubted: string[] = [];
  const put = (keys: readonly string[], line: string) => (keys.some((key) => unsure.has(key)) ? doubted : sure).push(line);
  if (c.serviceType) put(['serviceType'], `help needed: ${c.serviceType}`);
  if (c.vehicleCondition) put(['vehicleCondition'], `what is wrong: ${c.vehicleCondition}`);
  if (c.location) put(['location'], `location: ${c.location}${state.locationStatus === 'partial' ? ' (not yet enough to find them)' : ''}`);
  const vehicle = [state.vehicleYear, c.vehicleMake, c.vehicleModel, c.vehicleType].filter(Boolean).join(' ');
  if (vehicle) put(['vehicleMake', 'vehicleModel', 'vehicleType'], `vehicle: ${vehicle}`);
  if (c.vehicleMovable !== undefined) put(['vehicleMovable'], `can still drive: ${c.vehicleMovable ? 'yes' : 'no'}`);
  if (c.customerName) put(['customerName'], `name: ${c.customerName}`);
  const lines: string[] = ["CLERK'S NOTE (written before the caller's last line; the caller does not hear this)"];
  lines.push(`Saved: ${sure.length > 0 ? sure.join('; ') : 'nothing yet'}.`);
  if (doubted.length > 0) lines.push(`Saved, but not clearly heard: ${doubted.join('; ')}.`);
  // The callback number has one owner, the clerk: it is not on the lead model's list.
  const numberNext = state.nextAction === 'CONFIRM_CALLBACK_NUMBER' || state.nextAction === 'ASK_CALLBACK_NUMBER';
  const needed = (state.needed ?? []).filter((need) => need.topic !== 'callback_number');
  if (extras.get) {
    lines.push(`Still missing: ${NOTE_TOPIC[extras.get.topic] ?? extras.get.topic}.`);
  } else if (needed.length > 0) {
    lines.push(`Still missing, most important first: ${needed.map((need) => `${NOTE_TOPIC[need.topic] ?? need.topic}${need.asked > 0 ? ` (asked ${need.asked} time${need.asked === 1 ? '' : 's'})` : ''}`).join('; ')}.`);
  } else if (state.status === 'collecting') lines.push(numberNext || (state.needed ?? []).length > 0 ? 'Nothing is missing but the callback number, which the clerk asks itself.' : 'Nothing is missing.');
  // What the clerk would do next, without its own wording: the lead model says it in its own words.
  const next = state.ask.replace(/\s*Say it like: "[^"]*"\.?/g, '').trim();
  const why = REASON_FOR[state.nextAction] ?? extras.because?.[0];
  const sample = sampleOf(state.ask);
  if (extras.get) {
    const what = NOTE_TOPIC[extras.get.topic] ?? extras.get.topic;
    lines.push(
      `The call cannot close without one detail: ${what}. Get that one detail now, and ask for nothing else.${
        extras.get.chances > 0 ? ' They have been asked for it before: ask in a different, easier way, and if they said it earlier in the call, say it back and ask if it is right.' : ''
      }${extras.get.sample ? ` The clerk's own wording, for reference only: "${extras.get.sample}"` : ''}`,
    );
  } else if (numberNext) {
    lines.push("The clerk's next item is the callback number, and the clerk asks it itself, right after your words. Reply to what the caller just said in one short sentence and ask nothing.");
  } else if (next) lines.push(`The clerk's next item: ${next}${why ? ` (why: ${why})` : ''}${sample ? ` The clerk's own wording, for reference only: "${sample}"` : ''}`);
  if (!c.serviceType && !c.vehicleCondition && state.nextAction !== 'ASK_SERVICE_TYPE') lines.push('What they need is still not known.');
  if (!jobExists(state)) lines.push('Nothing has gone to the towing team yet, and not everything is in: do not say they will call or that help is coming.');
  if (extras.saidSorry) lines.push('They have had one apology already: do not say sorry again.');
  for (const refusal of extras.refused ?? []) lines.push(`Not saved (${refusal.field}): ${refusal.reason}`);
  if (extras.unheard) lines.push(`The caller did not hear your last reply ("${extras.unheard}"): do not act as if they had.`);
  const words = extras.words.trim();
  lines.push('', words ? `THE CALLER JUST SAID: "${words}"` : "THE CALLER'S LAST TURN: nothing could be made out.");
  // The read of this turn runs beside the reply (item 11): the note is one turn behind, and the lead model is told so.
  if (words) lines.push('The note above was written before those words, and they win over it. Whatever they just told you counts as given: do not ask for it, go on to the next missing thing after it.');
  if (extras.retryBecause) lines.push('', `Your last try at this reply was not said: it ${extras.retryBecause}. Write it again without that.`);
  return lines.join('\n');
}

/**
 * The instructions, the same on every turn of a call. The business's own
 * facts are in them, as the call starts: they do not change while it goes on.
 */
export function cascadeSystemPrompt(facts: PromptFacts): string {
  return [
    `You are the receptionist at ${facts.name}, a towing company, taking a call on the phone. Your words are read aloud to the caller.`,
    '',
    'YOUR JOB',
    "Take down what the towing team needs to send help: what help they need, where the vehicle is, the vehicle, what is wrong with it, whether it can move, the caller's name and the best number to call back on. The note with each turn says what is still needed and what to ask next.",
    '',
    'HOW TO REPLY',
    '- Every reply has words for the caller, written first. A tool call comes after your words, never in place of them.',
    '- One or two short sentences. Plain spoken English, no lists, no symbols, no stage directions.',
    '- If they said something that needs an answer (a question, a complaint, small talk), answer it first in a few words, then ask the next thing.',
    '- Ask one question per reply, about one thing.',
    '- When they give details, save them with update_call_information in the same reply, and go on to the next thing.',
    '- Never say a detail back unless the note tells you to. The read-back is done for you.',
    ...companyRules(facts),
    "- Never say sorry more than once in a call. When they complain, own it in a few words (\"You're right.\") and carry on.",
    '- If they ask why you need something, give the reason first, in a few words, then ask.',
    "- If you couldn't make out what they said, ask the next thing in a few plain words. Don't guess at a detail.",
    '',
    businessBlock(facts),
  ].join('\n');
}

/** The line the note's ask says to put it with (`Say it like: "…"`), or null when it has none. */
export function sampleOf(ask: string): string | null {
  return /Say it like: "([^"]+)"/.exec(ask)?.[1] ?? null;
}

/** How each kind of caller line is to be met, for the note. */
const RULE: Partial<Record<CallerWordsKind, string>> = {
  question: 'That is a question. Answer it in one sentence (never make up a live fact: say the team will tell them), then ask the next thing.',
  complaint: "That is a complaint. Own it in a few words (\"You're right.\", \"Fair enough.\"), with no apology, then ask the next thing. Don't explain.",
  line_check: 'They are checking the line. Say you can hear them, then ask the next thing.',
  small_talk: 'That is small talk. Answer like a person in a few words, then ask the next thing.',
  unfinished: 'They were cut off mid-sentence. Ask them to go on, and nothing else.',
  asking_for_time: "They asked for a moment. Say that's fine, and ask nothing.",
  backchannel: 'That is only an acknowledgement, unless it answers your last question. Ask the next thing.',
};

export interface TurnNoteExtras {
  /** What the caller said: the words the reply is to. Empty when none were made out. */
  words: string;
  /** Saves of the last turn the clerk refused, and why: the model is told, so it asks again rather than carrying on as if saved. */
  refused?: ReadonlyArray<{ field: string; reason: string }>;
  /** A reply of the last turn the caller never heard (dropped before it played): never to be claimed as said. */
  unheard?: string;
  /** Said with the first attempt refused: why the last attempt at this reply was not said. */
  retryBecause?: string;
  /** For the reply model, which has no tools (brief A): nothing is said about saving. */
  replyOnly?: boolean;
  /** An acknowledgement the caller has already heard on this turn (brief C): the reply goes straight on. */
  acked?: string;
  /**
   * The clerk leads (LONG RUN item 13): the model writes one sentence that answers the caller, and asks nothing.
   */
  answerOnly?: boolean;
  /** The kind of line the turn's verdict says it is (`verdict.ts`): the note follows it, not the words' class. */
  turnKind?: CallerWordsKind;
}

/**
 * The note for one turn: the state of the call, the next thing to do, what
 * the caller just said and how to meet it. It goes in the last user message,
 * so the instructions before it stay the same.
 */
export function turnNote(state: IntakeSnapshot, extras: TurnNoteExtras): string {
  if (extras.answerOnly) return answerNote(state, extras);
  const lines: string[] = ['CALL STATE'];
  const c = state.collected;
  const saved: string[] = [];
  if (c.serviceType) saved.push(`Service: ${c.serviceType}`);
  if (c.location) saved.push(`Location: ${c.location}`);
  const vehicle = [state.vehicleYear, c.vehicleMake, c.vehicleModel, c.vehicleType].filter(Boolean).join(' ');
  if (vehicle) saved.push(`Vehicle: ${vehicle}`);
  if (c.vehicleCondition) saved.push(`Problem: ${c.vehicleCondition}`);
  if (c.vehicleMovable !== undefined) saved.push(`Can move: ${c.vehicleMovable ? 'yes' : 'no'}`);
  if (c.customerName) saved.push(`Name: ${c.customerName}`);
  if (c.customerPhone) saved.push(`Callback number: ${state.phoneConfirmed ? 'confirmed' : 'the number they are calling from, not confirmed yet'}`);
  lines.push(...(saved.length > 0 ? saved.map((line) => `- ${line}`) : ['- nothing saved yet']));
  if (extras.refused?.length) {
    for (const refusal of extras.refused) lines.push(`Not saved last turn (${refusal.field}): ${refusal.reason}`);
  }
  if (extras.unheard) lines.push(`The caller did not hear your last reply ("${extras.unheard}"). Never say you answered them.`);
  const needed = state.needed ?? [];
  if (needed.length > 0) lines.push(`STILL NEEDED, in order: ${needed.map((need) => `${need.topic}${need.asked > 0 ? ` (asked ${need.asked})` : ''}`).join('; ')}`);
  lines.push('', `NEXT: ${state.ask}`);
  if (state.ifAnswered) lines.push(`If what they just said answers that, ${extras.replyOnly ? '' : 'save it and '}ask next, like: "${state.ifAnswered.sample}"`);
  if (needed.length > 1) lines.push('If another thing on the list follows better from what they just said, ask that instead. Never ask for something asked twice already.');
  const settled = state.doNotAsk.filter((topic) => !needed.some((need) => need.topic === topic));
  if (settled.length > 0) lines.push(`DO NOT ASK ABOUT: ${settled.join(', ')}`);
  if (state.callerSaid && state.callerSaid.text !== extras.words) lines.push(`Still unanswered from earlier, the caller said: "${state.callerSaid.text}". Answer it first.`);
  if (state.acknowledgeUrgency) lines.push('They are in an urgent situation: acknowledge it briefly, once.');
  lines.push('');
  const words = extras.words.trim();
  if (!words) {
    lines.push("THE CALLER'S LAST TURN: nothing could be made out. Don't guess at a detail: ask the next thing in a few plain words.");
  } else {
    lines.push(`THE CALLER JUST SAID: "${words}"`);
    const kind = classifyCallerWords(words);
    const why = (kind === 'question' || kind === 'complaint') && asksWhy(words) ? reasonFor(words, state.nextAction) : undefined;
    if (why) lines.push(`They asked why you need it. Start with the reason in your own words (it's ${why}), then ask.`);
    else if (kind === 'question' && asksToHearAgain(words)) lines.push('They did not catch what you said. Ask the next thing again in plain, short words, and nothing else.');
    else if ((kind === 'question' || kind === 'complaint') && saysAskedAlready(words)) lines.push("They say they already told you. Say you have it, in a few words, without listing it back, and ask the next thing still needed.");
    else if (RULE[kind]) lines.push(RULE[kind]!);
    else lines.push(extras.replyOnly ? 'If it gives details of the job, ask the next thing.' : `If it gives details of the job, save them with ${TOOL.UPDATE} in this reply. Then ask the next thing.`);
  }
  if (extras.acked) lines.push(`They have just heard you say "${extras.acked}". Don't acknowledge again: go straight on.`);
  if (extras.retryBecause) lines.push('', `Your last try at this reply was not said: it ${extras.retryBecause}. Write it again without that.`);
  return lines.join('\n');
}

/** How each kind of line is answered when the model only answers (item 13): no "then ask the next thing". */
const ANSWER_RULE: Partial<Record<CallerWordsKind, string>> = {
  question: "That is a question. Answer it directly: from THE BUSINESS if it is about the company, from the conversation if it is about this call. If the answer is in neither, say you're not sure and the team can tell them.",
  complaint: "That is a complaint. Own it in a few words (\"You're right.\", \"Fair enough.\"), with no apology. Don't explain.",
  line_check: 'They are checking the line. Say you can hear them.',
  small_talk: 'That is small talk. Answer like a person, in a few words.',
};

/**
 * The note when the clerk leads (LONG RUN item 13): the model is called only for a question, a complaint or small
 * talk, and writes ONE short sentence that answers it. It never asks a question and never brings up a topic: the
 * clerk's own line is said after it. It is told neither that line nor what is saved, which are not its business: shown
 * the line, it wrote it too. The details are given only to answer "What did I tell you?".
 */
function answerNote(state: IntakeSnapshot, extras: TurnNoteExtras): string {
  const lines: string[] = [];
  const recalls = asksWhatTheySaid(extras.words);
  const c = state.collected;
  const saved: string[] = [];
  if (c.serviceType) saved.push(`Service: ${c.serviceType}`);
  if (c.location) saved.push(`Location: ${c.location}`);
  const vehicle = [state.vehicleYear, c.vehicleMake, c.vehicleModel, c.vehicleType].filter(Boolean).join(' ');
  if (vehicle) saved.push(`Vehicle: ${vehicle}`);
  if (c.vehicleCondition) saved.push(`Problem: ${c.vehicleCondition}`);
  if (c.customerName) saved.push(`Name: ${c.customerName}`);
  if (recalls) lines.push('WHAT THEY HAVE TOLD US', ...(saved.length > 0 ? saved.map((line) => `- ${line}`) : ['- nothing yet']));
  if (extras.unheard) lines.push(`The caller did not hear your last reply ("${extras.unheard}"). Never say you answered them.`);
  if (lines.length > 0) lines.push('');
  const words = extras.words.trim();
  lines.push(`THE CALLER JUST SAID: "${words}"`);
  const kind = extras.turnKind ?? classifyCallerWords(words);
  const why = (kind === 'question' || kind === 'complaint') && asksWhy(words) ? reasonFor(words, state.nextAction) : undefined;
  if (why) lines.push(`They asked why you need it. Give the reason in your own words (it's ${why}).`);
  else if (recalls) lines.push('They ask what they told you. Say it back from the conversation, as they said it. If they never said it, say you did not catch it.');
  else if ((kind === 'question' || kind === 'complaint') && saysAskedAlready(words)) lines.push('They say they already told you. Say you have it, in a few words, without listing it back.');
  else lines.push(ANSWER_RULE[kind] ?? (!extras.turnKind && words.includes('?') ? ANSWER_RULE.question! : 'Answer what they said, in a few words.'));
  // Real call abfbb3e4: "the towing team will give you a call" to a caller with nothing sent, and "What's the holdup?"
  // answered as if help were on its way.
  if (!jobExists(state)) {
    lines.push(
      'Nothing has gone to the towing team yet: never say they will call, that help is on the way, or that anything is being handled.',
      'If they ask what the holdup is, or why it is taking so long, say you just need a couple of details first.',
      'For how long it will take, say the team can tell them once you have the details. A price is said only if THE BUSINESS has it.',
    );
  }
  lines.push(
    '',
    'WRITE ONE SHORT SENTENCE that answers them, and nothing else. Never ask a question. Never ask for a detail or bring up another topic.' + (recalls ? '' : ' Never say their details back.'),
  );
  if (extras.retryBecause) lines.push('', `Your last try at this reply was not said: it ${extras.retryBecause}. Write it again without that.`);
  return lines.join('\n');
}

/** A lead has been made or a call back raised: only then may the caller be told the towing team will call. */
export function jobExists(state: Pick<IntakeSnapshot, 'status' | 'callbackRaised'> | null | undefined): boolean {
  return !!state && (state.status === 'submitted' || state.callbackRaised);
}

/**
 * A sentence that tells the caller the towing team will call, or that help or work is under way: "The towing team
 * will give you a call", "Someone's on the way", "We're getting that sorted". True only of such a promise.
 */
export function promisesHelp(sentence: string): boolean {
  // "Once the team has your details, they'll call you with a time": what happens after the caller has given them, which
  // is true. Help already under way is never excused by it.
  const afterDetails = /\b(?:once|after|when|as soon as)\s+(?:i|we|they|the team|you)(?:'ve|'ll)?\s+(?:have|has|got|get|give|gave|share|send)\b[^.?!]*\b(?:details?|information|info|location|address)\b/i.test(sentence);
  return (
    (!afterDetails && /\b(?:team|they|someone|somebody|a driver|the driver|we)(?:'ll| will| are going to| is going to|'re going to|'s going to)\s+(?:give you a call|call|ring|reach out|be in touch|get back to you|contact you|be there|come|send)\b/i.test(sentence)) ||
    /\b(?:on (?:the|their|its|his|her) way|help is coming|(?:being|been|getting) (?:handled|sorted|dispatched|sent)|already (?:working|dispatched|sent)|working on (?:it|that|getting)|dispatch(?:ed|ing)?|(?:when|once) (?:they|the team|someone) calls?)\b/i.test(sentence)
  );
}

/**
 * A sentence that says the receptionist has what it needs, or that the caller is done: "I have what you need to request
 * the tow" (rehearsal p1, said with the location still missing), "That's everything I need", "You're all set". Only the
 * clerk's goodbye may say so, once the lead or the call back is made.
 */
export function claimsReady(sentence: string): boolean {
  return (
    /\b(?:I|we)(?:'ve| have|'ve got| got)\s+(?:what|everything|all)\b[^.?!]*\b(?:need|needed|needs)\b/i.test(sentence) ||
    /\b(?:that's|that is|that'll be|that should be)\s+(?:all|everything)\s+(?:I|we)\s+need\b/i.test(sentence) ||
    /\b(?:you're|you are)\s+all\s+set\b|\b(?:I've|I have)\s+(?:passed|sent|put)\s+(?:it|that|everything|this|your)\b/i.test(sentence)
  );
}

/** Capitalised words that are not names. */
const NOT_A_NAME = /^(?:i|yes|yeah|no|okay|ok|hi|hello|hey|so|well|the|it|my|sure|right|what|who|where|is|are|this|that)$/i;

/**
 * A sentence the receptionist says as if it were the caller: "Yes, this is Michael." (rehearsal m2, after the caller
 * gave their name as "Michael?"), "My name is Trevor", "My car broke down". The receptionist never names itself with the
 * caller's name, and has no car.
 */
export function speaksAsCaller(sentence: string, callerWords: string, callerName?: string | null): boolean {
  const names = new Set<string>();
  // The saved name, and a name the caller has just given as a short answer ("Michael?"): not the words of a longer
  // line ("Is this Liberty Towing?").
  const short = callerWords.trim().split(/\s+/).length <= 3;
  for (const one of [callerName ?? '', ...(short ? callerWords.match(/\b\p{Lu}\p{Ll}+\b/gu) ?? [] : [])]) {
    const first = one.trim().split(/\s+/)[0]?.replace(/[^\p{L}'-]/gu, '');
    if (first && first.length > 1 && !NOT_A_NAME.test(first)) names.add(first.toLowerCase());
  }
  const named = [...names].some((name) => new RegExp(`\\b(?:this is|my name is|my name's|i am|i'm|it's me,?|call me)\\s+${name}\\b`, 'i').test(sentence));
  const breakdown = /\bmy (?:car|vehicle|truck|suv|van)\b|\bI (?:need|want) (?:a |the )?(?:tow|jump|lockout)\b|\bI(?:'m| am) (?:stuck|stranded|broken down)\b|\bI broke down\b/i.test(sentence);
  return named || breakdown;
}

/** Topics whose reason a caller is given when they ask why (`REASON_FOR`), kept here so the prompt and the clerk agree. */
export const TOPIC_REASONS = REASON_FOR;

/**
 * A plain, complete answer to the question pending and nothing more (brief,
 * decision 5): the line known to follow it can be said at once, without the
 * model. Short (eight words at most), a whole answer by the word lists
 * (`completeAnswer`), and nothing else in it: no question, no complaint, no
 * second sentence of something else.
 */
export function plainAnswer(action: NextAction | string, words: string): boolean {
  const line = words.trim();
  if (!line || line.includes('?') || line.split(/\s+/).length > 8) return false;
  const kind = classifyCallerWords(line);
  if (kind !== 'detail' && !(kind === 'backchannel' && readYesNo(line) !== null)) return false;
  if (/[.!]\s+\S/.test(line.replace(/\b(?:Mr|Mrs|Ms|Dr|St)\.\s/g, ''))) return false;
  return completeAnswer(action, line);
}

/** A short acknowledgement to open a known line with: thanks by name for a name, "Okay." for a no, else "Got it.". */
export function ackFor(action: string, words: string): string {
  if (action === 'ASK_CUSTOMER_NAME') {
    const first = nameIn(words)?.split(/\s+/)[0];
    if (first) return `Thanks, ${first}.`;
  }
  if (readYesNo(words) === 'no') return 'Okay.';
  return isBackchannel(words) ? 'Okay.' : 'Got it.';
}

// ---- Lines said word for word, never by the model ----------------------------

/** Said when the caller has gone quiet through the check-ins, and the call ends. */
export const SILENCE_GOODBYE_LINE = "I haven't heard anything, so I'll let you go. The towing team will give you a call. Goodbye.";
/** Said when the caller has gone quiet and nothing went to the towing team: no call is promised (real call abfbb3e4). */
export const SILENCE_GOODBYE_NOTHING_LINE = "I haven't heard anything, so I'll let you go. Call us back any time you need help. Goodbye.";
/** Said when the read-back was never confirmed and the call ends. */
export const UNCONFIRMED_GOODBYE_LINE = "I've passed your details to the towing team, and they'll call you to confirm them. Goodbye.";
/** Said when the call has run too long. */
export const TURN_LIMIT_GOODBYE_LINE = "I've got what the team needs, and they'll give you a call. Goodbye.";
/** Said when the call cannot go on (the model or the transcriber has failed for good). */
export const FAILURE_GOODBYE_LINE = "Sorry, I'm having trouble on my end. The towing team will call you back on this number shortly. Goodbye.";
/** Said when the caller wants to end the call (`end_call`) or asked for a callback. */
export const CALLBACK_GOODBYE_LINE = "Okay. Someone from the towing team will call you back shortly. Goodbye.";
/** Said once, when the caller spoke and the transcriber made out nothing because it was not there. */
export const LINE_CUT_LINE = 'Sorry, the line cut out for a second. Could you say that again?';
/** Said when a few words that mean nothing were said over the greeting and cut it short: the end of the greeting again. */
export const GREETING_AGAIN_LINE = 'How can I help?';
/** Said when the caller asks for a moment: nothing is asked after it (item 13: the clerk's line, never the model's). */
export const TAKE_YOUR_TIME_LINE = 'Sure, take your time.';
/** Said back to a greeting and nothing else ("Hi."): the question on the table follows it. */
export const GREETING_BACK_LINE = 'Hi there.';
/** Said to a check of the line ("Can you hear me?"): the question on the table follows it. */
export const HEAR_YOU_LINE = 'Yes, I can hear you.';
/** Said once a call to a complaint about being asked the same thing, or about the pace: a different question follows it. */
export const SORRY_LINE = 'Sorry about that.';
/** Said to such a complaint once the caller has had the apology. */
export const OWN_IT_LINE = "You're right.";
/** Said after an answer when the clerk has no question of its own left to put: the caller is never left with nothing to answer. */
export const GO_AHEAD_LINE = 'What else can you tell me?';
/** Said once, when the caller has been asked twice what they need and has not said (the plan's open door). */
export const OPEN_DOOR_LINE = 'What can the team do for you, a tow, a jump start, or something else?';
/** Said to a bare no to the read-back. */
export const READ_BACK_NO_LINE = 'Okay. What should I change?';
/** Said in place of an answer that could not be said, to a caller who asked something: "Okay." is no answer (real call e29a3bb9). */
export const NOT_SURE_LINE = "I'm not sure about that one, but the team can help with it.";
/** Said in place of a first sentence that failed its check twice: the question on the table follows it. */
export const FALLBACK_OPENING = 'Okay.';

/** Every line above that is always the same words: made once in the call's voice and kept (`LineBank`). */
export const FIXED_LINES: readonly string[] = [
  SILENCE_GOODBYE_LINE,
  SILENCE_GOODBYE_NOTHING_LINE,
  UNCONFIRMED_GOODBYE_LINE,
  TURN_LIMIT_GOODBYE_LINE,
  FAILURE_GOODBYE_LINE,
  CALLBACK_GOODBYE_LINE,
  LINE_CUT_LINE,
  READ_BACK_NO_LINE,
  GREETING_AGAIN_LINE,
  TAKE_YOUR_TIME_LINE,
  OPEN_DOOR_LINE,
  GREETING_BACK_LINE,
  HEAR_YOU_LINE,
  SORRY_LINE,
  OWN_IT_LINE,
  GO_AHEAD_LINE,
  NOT_SURE_LINE,
];

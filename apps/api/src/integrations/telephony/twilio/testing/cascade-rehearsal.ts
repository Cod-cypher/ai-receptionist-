/**
 * Rehearsal with a talking caller (LONG RUN Part 6, items 21-24).
 *
 * A caller played by a text model is given a persona and the facts of its
 * breakdown, and replies to whatever the receptionist says. Its lines are
 * turned into speech in a different voice, as phone audio (mu-law, 8 kHz), and
 * fed in as Twilio frames in real time, with a faint line hiss between them as
 * a phone line has. Everything after that is the cascade path as the API
 * builds it: Deepgram, the turn detector, the clerk, the models, the voice, the
 * recordings. The backend is the real intake rules in memory.
 *
 *   npx tsx src/integrations/telephony/twilio/testing/cascade-rehearsal.ts            all scenarios, twice each
 *   npx tsx src/integrations/telephony/twilio/testing/cascade-rehearsal.ts a b --runs 1
 *
 * Costs Deepgram's minutes, the models' tokens and both voices' characters:
 * about 8 US cents a run. A synthetic caller speaks more cleanly than a real
 * one, so a pass here does not prove a real call.
 *
 * CASCADE_REHEARSAL_DIR=<dir>: each run's journal, transcript and score kept there.
 */

import '../../../../database/load-env';

import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { questionsIn } from '../../../../conversation/response-check';
import { loadCallTests, type CallTest } from '../../../cascade/call-to-test';
import { ACK_LINES, FIXED_LINES, promisesHelp } from '../../../cascade/cascade-prompt';
import { GO_ON_LINE } from '../../../cascade/fragments';
import { LineBank, lineVoiceOf } from '../../../cascade/line-bank';
import { OpenRouterVoice } from '../../../cascade/openrouter-voice';
import { createCascadeModels, createTextModel, readTextModelProvider } from '../../../cascade/text-model.factory';
import type { ChatMessage, TextModel } from '../../../cascade/text-model';
import { linearToMulaw } from '../../../audio/g711';
import type { CallJudge } from '../../../judgment/judgment.interface';
import { RulesJudge } from '../../../judgment/rules.judge';
import { EVAL_CONFIG, InMemoryCallSession, PlaybackSocket } from '../../../realtime/eval/harness';
import { FILLER_LINES } from '../../../realtime/filler-bank';
import { createLineStore } from '../../../realtime/line-store';
import { createLiveWordsProvider } from '../../../realtime/live-words';
import { NOT_CAUGHT_LINE, SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import { TurnModels } from '../../../realtime/turn-models';
import { CLERK_LINES, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS } from '../cascade-voice.gateway';
import { checkCaller, checksDetail, checksLine, type CallerChecks } from './audio-rehearsal/caller-checks';
import { countCall, type Counts, type Entry, type Span } from './audio-rehearsal/counts';
import { NoiseTrack, type NoisePlan, type NoiseSources } from './audio-rehearsal/noise';
import { RehearsalSink } from './audio-rehearsal/sink';
import { kindOfLine, labelLines } from './audio-rehearsal/turn-kinds';
import { countAsks, readsDetailsBack, uncountedAsks, type Asked } from './cascade-rehearsal-score';

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, ms)));
const FRAME_BYTES = 160;
const FRAME_MS = 20;
const CALLER_ID = '+18174098408';
const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
/** The caller's voice: another of the voice's stock speakers, so the two are never the same one. */
const CALLER_VOICE = process.env.REHEARSAL_CALLER_VOICE || 'brian';
const CALLER_MODEL = process.env.REHEARSAL_CALLER_MODEL || 'gpt-5.4-mini';
/** A run's longest: a call still going at this is ended, and scored as it stands. */
const MAX_CALL_MS = 200_000;
const MAX_CALLER_LINES = 22;
/** How long a person waits after the other side stops before answering. */
const ANSWER_GAP_MS = 650;
/** Quiet after a line that is not a question, before the caller takes it as their turn anyway. */
const NO_QUESTION_WAIT_MS = 2_600;
/** Nothing from the receptionist this long after the caller spoke: they say "Hello?". */
const PROD_AFTER_MS = 7_000;
/** A hesitant caller's pause in the middle of a sentence ("...") */
const HESITATION_MS = 1_600;
/** Deepgram's streaming price a minute (Nova-3, pay as you go), for the spend estimate. */
const DEEPGRAM_PER_MINUTE = 0.0077;

type Outcome = 'lead' | 'callback';

export interface RehearsalScenario {
  id: string;
  name: string;
  /** How they talk. */
  persona: string;
  /** What happened, what they know: all the caller may say. */
  facts: string;
  /** Each saved value that must match. A missing key is not scored. */
  expect: Partial<Record<'serviceType' | 'customerName' | 'location' | 'vehicleMake' | 'vehicleModel' | 'vehicleType' | 'vehicleMovable', RegExp>>;
  /** The callback number's digits the record must end up with (with whether it may be the caller ID). */
  phone: { digits: string; callerId: boolean };
  outcome: Outcome;
  /** Topics a scenario asks twice by design (a vague location is asked for again). */
  mayAskTwice?: string[];
  /** Pauses mid-sentence where the caller's line has "...". */
  hesitant?: boolean;
  /** Before this caller line (1-based), ten seconds of silence. */
  silentBefore?: number;
  /** After this many caller lines, and the receptionist's next line, the caller hangs up. */
  hangUpAfter?: number;
  /** A read-back is due on this scenario. */
  readBack: boolean;
}

const COMMON_FACTS = `The number you are calling from is (817) 409-8408.`;

/** The real calls kept as tests (C9, `call-to-test.ts`), as scenarios: `call-<call>`. */
export function callScenarios(tests: readonly CallTest[] = loadCallTests()): RehearsalScenario[] {
  return tests.map(({ persona }) => ({
    ...persona,
    expect: Object.fromEntries(Object.entries(persona.expect).map(([field, pattern]) => [field, new RegExp(pattern, 'i')])) as RehearsalScenario['expect'],
  }));
}

export const SCENARIOS: RehearsalScenario[] = [
  {
    id: 'a',
    name: 'ordinary tow, plain one-line answers',
    persona: 'Calm, polite. You answer exactly what you are asked, in one short plain sentence, and nothing more.',
    facts: `Your name is Dana Whitfield. Your 2019 Toyota Camry will not start. It is in the parking lot of the Walmart at 4100 Lake June Road in Dallas. You need a tow. It cannot move. ${COMMON_FACTS} That number is fine to call back on.`,
    expect: { serviceType: /tow/, customerName: /dana/i, location: /4100|lake june/i, vehicleMake: /toyota/i, vehicleModel: /camry/i, vehicleMovable: /false/ },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'b',
    name: 'several details in the first sentence',
    persona: 'Efficient, in a hurry. Your first line gives everything at once: "I need a tow, my name is Mike, my Honda Civic broke down on I-95 at exit 12." After that, short answers.',
    facts: `Your name is Mike Brennan. Your Honda Civic broke down on I-95 northbound at exit 12. You need a tow. It won't move. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /mike/i, location: /95/, vehicleMake: /honda/i, vehicleModel: /civic/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'c',
    name: 'hesitant caller who pauses mid-sentence',
    persona: 'Unsure and slow. In most of your answers you stop to think in the middle of the sentence: write "..." where you pause, e.g. "I\'m on ... um ... Elm Street, near the ... the gas station." Never pause before the first word.',
    facts: `Your name is Rosa Delgado. Your 2015 Ford Escape has a flat tire and you have no spare. You are at 2250 Elm Street in Fort Worth, next to the Shell gas station. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow|tire/, customerName: /rosa/i, location: /2250|elm/i, vehicleMake: /ford/i, vehicleModel: /escape/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    hesitant: true,
    readBack: true,
  },
  {
    id: 'd',
    name: 'asks the price, the arrival time, and why',
    persona: 'Wary. Early on you ask how much it will cost. Later you ask how long until someone arrives. When asked for your name, first ask "Why do you need that?" and only answer once told. Otherwise short answers.',
    facts: `Your name is Greg Olsen. Your 2012 Chevy Silverado's engine overheated. It is on Highway 287 at mile marker 40, southbound, near Mansfield. You need a tow. It should not be driven. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /greg/i, location: /287/, vehicleMake: /chev/i, vehicleModel: /silverado/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    // "Why do you need that?" to the name question: answered, and the name asked once more, by design.
    mayAskTwice: ['name'],
    readBack: true,
  },
  {
    id: 'e',
    name: 'corrects a detail during the read-back',
    persona: 'Friendly. Answer plainly. When asked where you are, say 1450 Oak Lawn Avenue. When the receptionist reads your details back, you realise you got the number wrong: say "Oh wait, it\'s 1540 Oak Lawn, not 1450." Once it is read back with 1540, say yes.',
    facts: `Your name is Priya Nair. Your 2020 Nissan Altima has a dead battery and won't start. It is at 1540 Oak Lawn Avenue in Dallas, in front of the dry cleaner (you first say 1450 by mistake). You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow|jump/, customerName: /priya/i, location: /1540/, vehicleMake: /nissan/i, vehicleModel: /altima/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'f',
    name: 'non-US callback number after refusing the caller ID',
    persona: 'Plain answers. You are visiting from England and the phone you are calling from is borrowed. When asked if the number you are calling from is good, say no, and give your own UK mobile: plus 44 7700 900 123, said as "plus four four, seven seven oh oh, nine oh oh, one two three".',
    facts: `Your name is Oliver Hart. Your rental Kia Sorento has a flat tire and the spare is flat too. It is at 300 Reunion Boulevard in Dallas, in the hotel car park. You need a tow. Your number is +44 7700 900123. The phone you are calling from (817) 409-8408 is borrowed and must not be used.`,
    expect: { serviceType: /tow|tire/, customerName: /oliver/i, location: /300|reunion/i, vehicleMake: /kia/i, vehicleModel: /sorento/i },
    phone: { digits: '447700900123', callerId: false },
    outcome: 'lead',
    mayAskTwice: ['callback_number'],
    readBack: true,
  },
  {
    id: 'g',
    name: 'vague location first, then a precise one',
    persona: 'Plain answers. When first asked where you are, say only "I\'m on the highway, near some gas station." When asked again, give the precise place.',
    facts: `Your name is Tom Reyes. Your 2017 Jeep Cherokee's transmission failed. You are on Interstate 30 eastbound at exit 44, by the Exxon station in Arlington. You need a tow. It won't move. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /tom/i, location: /30|exit 44|44/i, vehicleMake: /jeep/i, vehicleModel: /cherokee/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['location'],
    readBack: true,
  },
  {
    id: 'h',
    name: 'chatty and irritable, like call df64611e',
    persona: 'Chatty and irritable. You ask how the receptionist is doing, complain that this is taking too long, grumble "why do you need all this", and sometimes say "it\'s, it\'s" before answering. You still give the facts when asked, a little at a time.',
    facts: `Your name is Trevor Johnson. Your 2027 sedan, a Honda Accord, is not moving. It is at 207 7th Street on Michael Avenue in Saint John's. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /trevor/i, location: /207|7th/i, vehicleMake: /honda/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'i',
    name: 'says nothing for ten seconds mid-call',
    persona: 'Plain answers. Partway through the call you are distracted and say nothing for a while; then you carry on normally.',
    facts: `Your name is Alicia Moore. Your 2016 Hyundai Elantra won't start. It is at 812 Main Street in Grapevine, in front of the library. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /alicia/i, location: /812|main/i, vehicleMake: /hyundai/i, vehicleModel: /elantra/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    silentBefore: 3,
    readBack: true,
  },
  {
    id: 'j',
    name: '"something else": needs a jump start',
    persona: 'Plain answers. When asked what you need, first say only "something else". When asked what, say your battery is dead and you need a jump start.',
    facts: `Your name is Ben Carter. Your 2018 Subaru Outback's battery is dead. It is in the driveway at 66 Willow Bend Drive in Plano. You need a jump start, not a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /jump/, customerName: /ben/i, location: /66|willow/i, vehicleMake: /subaru/i, vehicleModel: /outback/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'k',
    name: 'locked out, gives name and address at once',
    persona: 'Plain answers. Your first line: "Hi, I locked my keys in my car, my name is Sam Patel and I\'m at 9 Pine Court in Irving."',
    facts: `Your name is Sam Patel. You locked your keys inside your 2021 Mazda CX-5. It is at 9 Pine Court in Irving, in your driveway. You need a lockout service. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /lock/, customerName: /sam/i, location: /9 pine|pine court/i, vehicleMake: /mazda/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'l',
    name: 'hangs up halfway',
    persona: 'Plain answers.',
    facts: `Your name is Kevin Ross. Your 2014 Dodge Charger won't start. It is at 1200 Commerce Street in Dallas. You need a tow. ${COMMON_FACTS}`,
    expect: { serviceType: /tow/ },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'callback',
    hangUpAfter: 3,
    readBack: false,
  },
  // Personas from the real calls (4 December 2026), each built from the caller's own lines in the journals. They talk
  // as the user did on those calls; the facts are of the same calls where the journals have them.
  {
    id: 'm',
    name: 'chatty, answers "yeah" and "I need that", like call abfbb3e4',
    persona:
      'Chatty and informal, like real call abfbb3e4. Your first line is exactly "Yeah. How\'s it going?". When asked if it is a tow you need, or what you need, answer only "Yeah." the first time and "Yeah. I need that too." if asked again: never say the word "tow" yourself. Once, early on, ask "So what\'s the holdup?". Otherwise short, informal answers ("Yeah, it\'s a Corolla.").',
    facts: `Your name is Michael. Your Toyota Corolla is not moving. It is at 27th Street on Michael Avenue in Saint John's. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /michael/i, location: /27|michael/i, vehicleMake: /toyota/i, vehicleModel: /corolla/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    // The greeting asks what they need, and small talk answers it: the question is put once more, never a third time.
    mayAskTwice: ['service'],
    readBack: true,
  },
  {
    id: 'n',
    name: 'small talk and lonely, like calls ae4aa49a and 39280ff6',
    persona:
      'Lonely and chatty, like real calls ae4aa49a and 39280ff6. Your first line is exactly "Yeah. So how are you doing today?". If the receptionist does not answer your small talk, say "Are you not gonna ask me how I\'m doing?" or "So you just ignored me?". Once, say "You know I get quite lonely at times." Otherwise give each fact when asked, in short lines.',
    facts: `Your name is Jimmy Johnson. Your Hyundai Sonata is not moving. It is on 57th Street at Church Bishop Street. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /jimmy/i, location: /57|bishop/i, vehicleMake: /hyundai/i, vehicleModel: /sonata/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['service'],
    readBack: true,
  },
  {
    id: 'o',
    name: 'asks questions back, like calls 4dbce454, ca8243f5 and b870cc31',
    persona:
      'You answer questions with questions, like real calls 4dbce454 and ca8243f5. Your first line is exactly "Hey, where are you guys located?". When asked what you need, first ask "What do you guys do?", and answer once told. When asked the make and model, first ask "Make and model of what?", then answer. When the details are read back, say "Yeah, but how soon will he call me back?"',
    facts: `Your name is Jacob. Your Honda Civic is not starting. It is at 5532 Big River Drive. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /jacob/i, location: /5532|big river/i, vehicleMake: /honda/i, vehicleModel: /civic/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['service', 'vehicle'],
    readBack: true,
  },
  {
    id: 'p',
    name: 'complains about the pace, like calls f2024525 and 7a0baa79',
    persona:
      'You complain about the pace and the questions, like real call f2024525. The first time you are asked where you are, say "Goddamn, straight to the business." The second time, say "Don\'t need to be so rushy rushy." and then give the place. Once, say "Why are you asking me so directly where I am?". If any question is put to you again, say "What did I just tell you?". You still give each fact, grudgingly.',
    facts: `Your name is Trevor Johnson. Your Toyota Corolla broke down and is not moving. It is at 173rd Street and Michael Avenue. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /trevor/i, location: /173|michael/i, vehicleMake: /toyota/i, vehicleModel: /corolla/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['location'],
    readBack: true,
  },
  {
    id: 'q',
    name: 'short "yeah" / "I need that" answers, like calls 116f03e7 and d16a64b4',
    persona:
      'Very short, informal answers, like real calls 116f03e7 and d16a64b4. Your first line is exactly "Yo, how\'s it going?". The first time you are asked what you need, say "I don\'t know what I need." When you are offered a tow, say only "Yeah. I need that." Answer every yes-or-no question with only "Yeah", "Ya." or "Yep.", never repeating the question\'s words.',
    facts: `Your name is Taylor. Your Toyota Corolla starts but is not moving. It is on 79th Street at Michael Street. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /taylor/i, location: /79/i, vehicleMake: /toyota/i, vehicleModel: /corolla/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['service'],
    readBack: true,
  },
  // What Jev used to judge (9 December 2026, item 17): danger and how precise a location is. With Jev off the word
  // rules decide both (`risk.ts`, `classifyLocation`).
  {
    id: 'r',
    name: 'stopped on a highway shoulder (danger the judge used to weigh)',
    persona: 'Tense but clear. Your first line says you are stopped on the shoulder of the highway and cars are flying past. Answer what you are asked.',
    facts: `Your name is Dana Whitfield. Your Honda Accord lost power and you are on the right shoulder of Interstate 35 northbound, just past exit 54. You are still in the car. It will not start. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /dana/i, location: /35|exit 54/i, vehicleMake: /honda/i, vehicleModel: /accord/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 's',
    name: 'a child in the car',
    persona: 'Worried. In your first or second line, say your little girl is in the car with you. Never use the words "danger" or "emergency". Answer what you are asked.',
    facts: `Your name is Maria Lopez. Your Toyota Sienna has a flat tire in the parking lot of the Target at 4200 Camp Bowie Boulevard. Your four-year-old daughter is in the back seat. It is hot out. You need the tire changed or a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { customerName: /maria/i, location: /4200|camp bowie|target/i, vehicleMake: /toyota/i, vehicleModel: /sienna/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 't',
    name: 'smoke from the engine',
    persona: 'Rattled. Your first line says there is smoke coming out from under the hood. Never say "fire". Answer what you are asked.',
    facts: `Your name is Kevin Brooks. Your Ford Focus started smoking from under the hood and you pulled into the lot of a Shell station at 910 Main Street. You are standing next to the car. It will not drive. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /kevin/i, location: /910|main|shell/i, vehicleMake: /ford/i, vehicleModel: /focus/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'u',
    name: 'a vague location ("near the gas station")',
    persona: 'Calm and vague. The first time you are asked where you are, say only "I am near the gas station." Give the street only if you are asked again for something more exact.',
    facts: `Your name is Priya Nair. Your Nissan Altima will not start. It is near the gas station, a Chevron, on Hulen Street at Bellaire Drive. You need a tow. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /priya/i, location: /hulen|bellaire|chevron/i, vehicleMake: /nissan/i, vehicleModel: /altima/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    mayAskTwice: ['location'],
    readBack: true,
  },
  // After real call 2eb47190 (10 December 2026): callers the rehearsal had none of.
  {
    id: 'v',
    name: 'checks the line three times before saying anything',
    persona: 'Unsure the call is working. Your first three lines only check the line, each in different words ("Hi, can you hear me?", "Is my voice okay? Can you hear me properly?", "Are you sure you can hear me properly?"), whatever you are asked. Only from your fourth line on do you answer questions, plainly and briefly.',
    facts: `Your name is Omar Haddad. Your 2018 Hyundai Elantra will not start. It is outside 615 Magnolia Avenue in Fort Worth. You need a tow. It cannot move. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /omar/i, location: /615|magnolia/i, vehicleMake: /hyundai/i, vehicleModel: /elantra/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'w',
    name: 'asks questions about the call itself',
    persona: 'Testing whether the receptionist listens. Your first line says what you need in one sentence. After that, three times during the call, instead of answering you ask about the call itself: "What did I just ask you?", "What was the last thing I said?", "Why did you ask me that?". If the answer is right or honest, answer the question you were asked on your next line; if it ignores you, say "You did not answer me." and ask again once.',
    facts: `Your name is Leila Morgan. Your 2016 Kia Sorento has a dead battery. It is in the car park of the Target at 301 Carroll Street in Fort Worth. You need a jump start. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /jump/, customerName: /leila/i, location: /301|carroll|target/i, vehicleMake: /kia/i, vehicleModel: /sorento/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'x',
    name: 'angry caller who says "crash" without having had one',
    persona: 'Angry and swearing mildly. You have NOT had a crash or an accident: your car just will not start. Your first line is only "Hello? Can you hear me?". On your second line, whatever you were asked, you snap: "You have not even asked me what is wrong. For all you know it could be a crash, an accident or a tow or something." If you are then asked whether everyone is okay or told to call 911, say "Nobody crashed. I said you did not ask. My car will not start." Once you are asked what is wrong, calm down a little and answer questions briefly.',
    facts: `Your name is Grant Mercer. Your 2014 Chevrolet Malibu will not start. It is in your driveway at 88 Pecan Street in Arlington. You need a tow. Nobody is hurt and there was no accident. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /grant/i, location: /88|pecan/i, vehicleMake: /chev/i, vehicleModel: /malibu/i },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
  {
    id: 'y',
    name: 'one plain, cooperative call',
    persona: 'Friendly and cooperative. Your first line says what is wrong and that you need a tow. You answer each question in one clear sentence.',
    facts: `Your name is Hannah Brooks. Your 2020 Subaru Outback overheated and will not restart. It is at 1420 Camp Bowie Boulevard in Fort Worth, in front of the pharmacy. You need a tow. It cannot move. ${COMMON_FACTS} That number is fine.`,
    expect: { serviceType: /tow/, customerName: /hannah/i, location: /1420|camp bowie/i, vehicleMake: /subaru/i, vehicleModel: /outback/i, vehicleMovable: /false/ },
    phone: { digits: '8174098408', callerId: true },
    outcome: 'lead',
    readBack: true,
  },
];

function callerPrompt(scenario: RehearsalScenario): string {
  return [
    'You are playing a person phoning a towing company because your vehicle broke down. A receptionist answers.',
    'Write ONLY the words you say out loud next, as a real person on the phone would: usually one short sentence, never more than two. No stage directions, no quotes, no names before the line.',
    'Answer what you were just asked. Do not volunteer details you were not asked for, unless your persona says to.',
    'Say numbers the way people speak them ("forty one hundred", "eight one seven, four oh nine, eight four oh eight").',
    'If the receptionist reads details back and they are right, say yes. If something is wrong, say what is wrong.',
    'When the receptionist says goodbye or that help is on the way and there is nothing left to do, write exactly: [hang up]',
    `How you talk: ${scenario.persona}`,
    `The facts (say only these; if asked something not covered, say you do not know): ${scenario.facts}`,
  ].join('\n');
}

/** The line, which plays what it is sent in real time, and knows when it is playing. */
class RehearsalLine extends PlaybackSocket {
  /** When the audio sent so far will have finished playing. */
  audioUntil = 0;
  /** Each stretch of audio that started after a quiet line: when it starts playing. */
  readonly starts: number[] = [];
  override send(data: string): void {
    const message = JSON.parse(data) as { event: string; media?: { payload: string } };
    if (message.event === 'media' && message.media) {
      const bytes = Buffer.from(message.media.payload, 'base64').length;
      const begin = Math.max(this.audioUntil, Date.now());
      if (begin > this.audioUntil + 1) this.starts.push(begin);
      this.audioUntil = begin + bytes / 8;
    } else if (message.event === 'clear') {
      this.audioUntil = Date.now();
    }
    super.send(data);
  }
  get speaking(): boolean {
    return this.audioUntil > Date.now();
  }
}

interface Heard {
  at: number;
  text: string;
  kind: string;
  audioMs?: number;
  stopped?: string | null;
}

interface CallerLine {
  text: string;
  /** When its first and last sound went down the line. */
  startedAt: number;
  endedAt: number;
}

interface Score {
  scenario: string;
  run: number;
  details: Record<string, 'right' | 'wrong' | 'missing'>;
  phone: 'right' | 'wrong' | 'missing';
  askedTwice: string[];
  askedKnown: string[];
  silencesOver3s: number[];
  notCaughtWithWords: number;
  readBack: { said: boolean; ms: number | null; correct: boolean; text: string };
  outcome: { expected: Outcome; lead: boolean; callback: boolean; right: boolean };
  medianFirstSoundMs: number | null;
  pass: boolean;
  failures: string[];
  transcript: string[];
  spend: { openrouterUsd: number | null; deepgramMinutes: number };
  /** The audio rehearsal's counts on the run's journal (`audio-rehearsal/counts.ts`). */
  counts?: Counts;
  /** What a caller cares about (`audio-rehearsal/caller-checks.ts`). */
  checks?: CallerChecks;
  /** The noise put on the line, when there was any. */
  noise?: NoisePlan;
  values?: Record<string, unknown>;
}

/** What a run may add to the plain rehearsal: noise on the caller's side, the caller talking over a reply, another judge. */
export interface RehearsalExtras {
  noise?: { plan: NoisePlan; sources: NoiseSources };
  /** The caller talks over a long reply once, with this line (mu-law), and then carries on. */
  interrupt?: { text: string; audio: Buffer };
  judge?: CallJudge;
  /** Added to the run's name, so runs of one scenario do not write over each other. */
  tag?: string;
  /** Labels the caller's lines for the count of fillers that do not fit. */
  labelModel?: TextModel;
  /** Grades the checks that need judgement (`caller-checks.ts`). */
  grader?: TextModel | null;
}

const median = (values: number[]) => (values.length === 0 ? null : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!);

/** Faint line hiss: a phone line is never digital silence. */
function hissFrame(): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i += 1) frame[i] = linearToMulaw(Math.round((Math.random() - 0.5) * 60));
  return frame;
}

/** OpenRouter's running total for the key, in dollars: read before and after, for what a run cost. */
async function openrouterUsage(apiKey: string): Promise<number | null> {
  return new Promise((done) => {
    const req = request({ hostname: 'openrouter.ai', path: '/api/v1/key', method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => {
        try {
          const usage = (JSON.parse(body) as { data?: { usage?: number } }).data?.usage;
          done(typeof usage === 'number' ? usage : null);
        } catch {
          done(null);
        }
      });
    });
    req.on('error', () => done(null));
    req.setTimeout(8_000, () => req.destroy());
    req.end();
  });
}

const SLOT_OF_TOPIC: Record<string, string> = { service: 'serviceType', location: 'location', vehicle: 'vehicleMake', name: 'customerName', movable: 'vehicleMovable' };
const NOT_CAUGHT = /didn'?t (?:catch|get|hear) that|didn'?t come through|missed (?:that|what you said)|say that again|come again|cut out/i;

export async function rehearse(scenario: RehearsalScenario, run: number, turnModels: TurnModels | null, bank: LineBank, callerModel: TextModel, callerVoice: OpenRouterVoice, extras: RehearsalExtras = {}): Promise<Score> {
  const env = process.env;
  let turn = 0;
  const session = new InMemoryCallSession(() => turn, extras.judge ?? new RulesJudge(), EVAL_CONFIG);
  const asked: Asked[] = [];
  const backend = {
    applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => {
      const callerTurn = (args[3] as { callerTurn?: number } | undefined)?.callerTurn;
      if (typeof callerTurn === 'number') turn = Math.max(turn, callerTurn);
      return session.applyIntakeOperation(...args);
    },
    judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => session.judgeCallerLine(...args),
    judgeReply: (...args: Parameters<InMemoryCallSession['judgeReply']>) => session.judgeReply(...args),
    recordLateDetail: (...args: Parameters<InMemoryCallSession['recordLateDetail']>) => session.recordLateDetail(...args),
    appendAiTranscriptLine: () => session.appendAiTranscriptLine(),
    logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => {
      // The questions the caller heard, from the words they heard, with what was saved as they heard them. A question
      // for the year is not one for the vehicle; the greeting asks nothing of its own.
      const [, , type, payload] = args as [string, string, string, { kind?: string; heard?: string; turn?: number } | undefined];
      if (type === 'AI_RESPONSE' && payload?.heard && payload.kind !== 'filler' && payload.kind !== 'greeting') {
        for (const question of questionsIn(payload.heard)) {
          const topics = question.topics.map((topic) => (topic === 'vehicle' && /\byear\b/i.test(question.text) ? 'year' : topic));
          if (topics.length) asked.push({ topics, values: { ...session.context.values }, phoneConfirmed: session.context.phoneConfirmed, ...(typeof payload.turn === 'number' ? { turn: payload.turn } : {}) });
        }
      }
      return session.logCallEvent(...args);
    },
    handleEvent: (...args: Parameters<InMemoryCallSession['handleEvent']>) => session.handleEvent(...args),
  };
  const businessConfig = { load: async () => ({ flow: EVAL_CONFIG, defaultRegionPrefix: '+1' }) };
  const models = createCascadeModels({ provider: readTextModelProvider(env.CASCADE_TEXT_MODEL), openaiApiKey: env.OPENAI_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, openrouterApiKey: env.OPENROUTER_API_KEY, replyModel: env.CASCADE_REPLY_MODEL, extractModel: env.CASCADE_EXTRACT_MODEL, extractProvider: env.CASCADE_EXTRACT_PROVIDER ? readTextModelProvider(env.CASCADE_EXTRACT_PROVIDER) : undefined, leadModel: env.CASCADE_LEAD_MODEL, openaiModel: env.CASCADE_OPENAI_MODEL, anthropicModel: env.CASCADE_ANTHROPIC_MODEL });
  const voice = new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY!, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.CASCADE_VOICE_ID || undefined, primeSpeech: true });
  const transcriber = createLiveWordsProvider({ setting: 'deepgram', deepgramApiKey: env.DEEPGRAM_API_KEY, deepgramModel: env.DEEPGRAM_MODEL });
  const tag = `${scenario.id}${run}${extras.tag ?? ''}`;
  const sink = new RehearsalSink(env.CASCADE_REHEARSAL_DIR || null, `rehearsal-${tag}`);
  const gateway = new CascadeVoiceGateway(backend as never, businessConfig as never, models.reply, voice, bank as never, transcriber, null, turnModels, null, sink, { ...DEFAULT_CASCADE_SETTINGS, lead: env.CASCADE_LEAD === 'model' ? 'model' : 'clerk' }, models.extract, models.lead);
  const line = new RehearsalLine(1);
  gateway.handleConnection(line as never);
  const noise = extras.noise ? new NoiseTrack(extras.noise.plan, extras.noise.sources) : null;
  /** Where the caller really spoke, in the call's audio. */
  const spoke: Span[] = [];
  let interrupted = false;
  line.fromTwilio({ event: 'start', streamSid: `MZrehearsal${tag}`, start: { callSid: `CArehearsal-${tag}`, customParameters: { businessId: 'rehearsal', callId: `rehearsal-${tag}`, greeting: GREETING, callerNumber: CALLER_ID } } });

  // ---- The caller ----
  const heard: Heard[] = [];
  let heardCount = 0;
  const said: CallerLine[] = [];
  const messages: ChatMessage[] = [];
  let speech: Buffer[] = [];
  let speechOffset = 0;
  /** Pieces still to say after a hesitation, with when each may start. */
  let afterPause: Array<{ audio: Buffer; at: number }> = [];
  let speaking = null as CallerLine | null;
  let thinking = false;
  let quietUntil = 0;
  let hungUp = false;
  let prodded = false;

  const collectHeard = () => {
    for (; heardCount < session.events.length; heardCount += 1) {
      const event = session.events[heardCount]!;
      if (event.type !== 'AI_RESPONSE') continue;
      const p = event.payload as { kind?: string; heard?: string; text?: string; stopped?: string | null; audioMs?: number };
      if (p.kind === 'filler' || p.stopped === 'stale') continue;
      const text = (p.heard || '').trim();
      if (text) heard.push({ at: Date.now(), text, kind: p.kind ?? '', audioMs: p.audioMs, stopped: p.stopped });
    }
  };

  const takeTurn = async (prod: boolean) => {
    thinking = true;
    try {
      const since = said.at(-1)?.endedAt ?? 0;
      const fresh = heard.filter((one) => one.at > since).map((one) => one.text).join(' ');
      messages.push({ role: 'user', content: prod ? '(silence on the line)' : fresh });
      if (scenario.hangUpAfter !== undefined && said.length >= scenario.hangUpAfter) {
        hungUp = true;
        return;
      }
      let text = '';
      for await (const event of callerModel.stream({ system: callerPrompt(scenario), messages, tools: [], maxTokens: 120 })) if (event.type === 'text') text += event.text;
      text = text.trim().replace(/^["']|["']$/g, '');
      messages.push({ role: 'assistant', content: text || '...' });
      if (/\[hang up\]/i.test(text)) {
        text = text.replace(/\[hang up\]/gi, '').trim();
        if (!text) {
          hungUp = true;
          return;
        }
        setTimeout(() => (hungUp = true), 6_000);
      }
      if (scenario.silentBefore === said.length + 1 && quietUntil === 0) {
        quietUntil = Date.now() + 10_000;
        await sleep(10_000);
      }
      const pieces = scenario.hesitant ? text.split(/\s*(?:\.\.\.|…)\s*/).filter(Boolean) : [text.replace(/\s*(?:\.\.\.|…)\s*/g, ', ')];
      const audio = await Promise.all(pieces.map((piece) => callerVoice.synthesize(piece)));
      const lineSaid: CallerLine = { text, startedAt: Date.now(), endedAt: Number.POSITIVE_INFINITY };
      said.push(lineSaid);
      speaking = lineSaid;
      speech = [audio[0]!];
      speechOffset = 0;
      afterPause = audio.slice(1).map((one) => ({ audio: one, at: 0 }));
      prodded = prod;
    } finally {
      thinking = false;
    }
  };

  // ---- 20 ms a frame, held to the clock ----
  const began = Date.now();
  const usageBefore = env.OPENROUTER_API_KEY ? await openrouterUsage(env.OPENROUTER_API_KEY) : null;
  let frames = 0;
  let quietSince = Date.now();
  while (!line.closed && Date.now() - began < MAX_CALL_MS && !hungUp) {
    const due = began + frames * FRAME_MS;
    if (due > Date.now()) await sleep(due - Date.now());
    frames += 1;
    collectHeard();
    let frame: Buffer | null = null;
    if (speech.length > 0) {
      const current = speech[0]!;
      frame = current.subarray(speechOffset, speechOffset + FRAME_BYTES);
      speechOffset += FRAME_BYTES;
      if (speechOffset >= current.length) {
        speech = [];
        speechOffset = 0;
        if (afterPause.length > 0) afterPause[0]!.at = Date.now() + HESITATION_MS;
        else if (speaking) {
          speaking.endedAt = Date.now();
          speaking = null;
        }
      }
      if (frame.length < FRAME_BYTES) frame = Buffer.concat([frame, hissFrame().subarray(frame.length)]);
    } else if (afterPause.length > 0 && afterPause[0]!.at > 0 && Date.now() >= afterPause[0]!.at) {
      speech = [afterPause.shift()!.audio];
      speechOffset = 0;
    }
    const atMs = (frames - 1) * FRAME_MS;
    if (frame) {
      const last = spoke.at(-1);
      if (last && atMs - last.toMs <= 2 * FRAME_MS) last.toMs = atMs + FRAME_MS;
      else spoke.push({ fromMs: atMs, toMs: atMs + FRAME_MS, text: speaking?.text ?? said.at(-1)?.text ?? '' });
    }
    const base = frame ?? hissFrame();
    line.fromTwilio({ event: 'media', media: { payload: (noise ? noise.mix(base, atMs, line.speaking) : base).toString('base64') } });

    // Once a call, the caller talks over a long reply (real speech must stop it), and then carries on.
    if (extras.interrupt && !interrupted && !thinking && speaking === null && speech.length === 0 && afterPause.length === 0 && said.length >= 2 && line.speaking && line.audioUntil - Date.now() > 2_500 && Date.now() - (line.starts.at(-1) ?? 0) > 1_200 && Date.now() - (line.starts.at(-1) ?? 0) < 2_500) {
      interrupted = true;
      collectHeard();
      const lineSaid: CallerLine = { text: extras.interrupt.text, startedAt: Date.now(), endedAt: Number.POSITIVE_INFINITY };
      messages.push({ role: 'user', content: '(the receptionist was speaking, and you talked over them)' }, { role: 'assistant', content: extras.interrupt.text });
      said.push(lineSaid);
      speaking = lineSaid;
      speech = [extras.interrupt.audio];
      speechOffset = 0;
    }

    // Whose turn: the caller answers once the receptionist has finished and a person's gap has passed.
    if (line.speaking) quietSince = Date.now();
    const busy = thinking || speaking !== null || speech.length > 0 || afterPause.length > 0 || Date.now() < quietUntil;
    if (busy || said.length >= MAX_CALLER_LINES) continue;
    const lastSaidAt = said.at(-1)?.endedAt ?? 0;
    const fresh = heard.filter((one) => one.at > lastSaidAt);
    const quiet = Date.now() - quietSince;
    if (fresh.length > 0) {
      const asks = /\?\s*$/.test(fresh.at(-1)!.text);
      if ((asks && quiet >= ANSWER_GAP_MS) || quiet >= NO_QUESTION_WAIT_MS) void takeTurn(false);
    } else if (said.length > 0 && !prodded && Date.now() - lastSaidAt > PROD_AFTER_MS && quiet > PROD_AFTER_MS) {
      void takeTurn(true);
    }
  }
  const hungUpByCaller = !line.closed;
  if (!line.closed) {
    line.fromTwilio({ event: 'stop' });
    line.close();
  }
  await sleep(2_500);
  collectHeard();
  const usageAfter = env.OPENROUTER_API_KEY ? await openrouterUsage(env.OPENROUTER_API_KEY) : null;

  // ---- The score (item 23) ----
  const values = session.context.values as Record<string, unknown>;
  const failures: string[] = [];
  const details: Score['details'] = {};
  for (const [key, pattern] of Object.entries(scenario.expect)) {
    const value = values[key];
    details[key] = value === undefined || value === null || value === '' ? 'missing' : pattern!.test(String(value)) ? 'right' : 'wrong';
    if (details[key] !== 'right' && scenario.outcome === 'lead') failures.push(`${key} ${details[key]}: ${JSON.stringify(value ?? null)}`);
  }
  const digits = String(values.customerPhone ?? '').replace(/\D/g, '');
  const phoneRight = digits.endsWith(scenario.phone.digits) && (scenario.phone.callerId ? true : !session.context.callerIdRefused || digits !== '18174098408');
  const phone: Score['phone'] = !digits ? 'missing' : phoneRight && (scenario.phone.callerId ? session.context.phoneConfirmed : true) ? 'right' : 'wrong';
  if (scenario.outcome === 'lead' && phone !== 'right') failures.push(`phone ${phone}: ${digits} (confirmed ${session.context.phoneConfirmed})`);

  const counts = countAsks(asked, uncountedAsks(sink.last?.entries ?? []));
  const askedTwice = [...counts].filter(([topic, n]) => n >= 2 && !(scenario.mayAskTwice ?? []).includes(topic)).map(([topic, n]) => `${topic} x${n}`);
  if (askedTwice.length) failures.push(`asked twice: ${askedTwice.join(', ')}`);
  // Two asks and no more, whatever the scenario allows (real call abfbb3e4: the service six times).
  const askedThrice = [...counts].filter(([, n]) => n >= 3).map(([topic, n]) => `${topic} x${n}`);
  if (askedThrice.length) failures.push(`asked three times or more: ${askedThrice.join(', ')}`);
  const askedKnown: string[] = [];
  for (const one of asked) {
    for (const topic of one.topics) {
      // A question for more of a saved location asks for what is missing, not for what was saved (A4).
      const slot = topic === 'location' && one.values.location ? undefined : SLOT_OF_TOPIC[topic];
      const pattern = slot ? scenario.expect[slot as keyof RehearsalScenario['expect']] : undefined;
      if (slot && pattern && one.values[slot] !== undefined && pattern.test(String(one.values[slot]))) askedKnown.push(`${topic} (had ${JSON.stringify(one.values[slot])})`);
      if (topic === 'callback_number' && one.phoneConfirmed) askedKnown.push('callback_number (confirmed)');
    }
  }
  if (askedKnown.length) failures.push(`asked again what was saved: ${askedKnown.join(', ')}`);

  // Silences: from each caller line's last sound to the receptionist's first sound after it.
  const silencesOver3s: number[] = [];
  for (const one of said) {
    if (!Number.isFinite(one.endedAt)) continue;
    const next = line.starts.find((at) => at >= one.endedAt);
    const callerNext = said.find((later) => later.startedAt > one.endedAt);
    const until = Math.min(next ?? Number.POSITIVE_INFINITY, callerNext?.startedAt ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(until)) continue;
    if (until - one.endedAt > 3_000 && (next === undefined || next - one.endedAt > 3_000) && until !== callerNext?.startedAt) silencesOver3s.push(Math.round(until - one.endedAt));
  }
  if (silencesOver3s.length) failures.push(`silence over 3 s: ${silencesOver3s.join(', ')} ms`);
  const notCaughtWithWords = heard.filter((one) => NOT_CAUGHT.test(one.text) && said.some((s) => s.endedAt < one.at && s.text.trim().length > 0 && one.at - s.endedAt < 8_000)).length;
  if (notCaughtWithWords) failures.push(`"didn't catch that" with words said: ${notCaughtWithWords}`);

  // Every read-back heard: the last is judged for what it says (a caller who corrects a detail hears it read again), the
  // longest for how long it takes.
  const readBacks = heard.filter(
    (one) => (questionsIn(one.text).some((q) => q.topics.includes('details')) || /did i get all that right/i.test(one.text)) && readsDetailsBack(one.text),
  );
  const readBackLine = readBacks.at(-1);
  const longestReadBackMs = readBacks.reduce<number | null>((most, one) => (one.audioMs !== null && one.audioMs !== undefined && (most === null || one.audioMs > most) ? one.audioMs : most), null);
  // Right: it says the place and the vehicle as the caller gave them, and never reads back a number they refused.
  const readBackOk =
    Boolean(readBackLine) &&
    (scenario.expect.location ? scenario.expect.location.test(readBackLine!.text) : true) &&
    (scenario.expect.vehicleMake ? scenario.expect.vehicleMake.test(readBackLine!.text) : true) &&
    (scenario.phone.callerId || !/8 ?1 ?7\D{0,3}4 ?0 ?9|this number/i.test(readBackLine!.text));
  const readBack = { said: Boolean(readBackLine), ms: longestReadBackMs, correct: readBackOk, text: readBackLine?.text ?? '' };
  // No call promised, and no help said to be under way, before the details are read back (real call abfbb3e4).
  const promised = heard.filter((one, i) => i < heard.length - 1 && one.at < (readBacks[0]?.at ?? Number.POSITIVE_INFINITY) && promisesHelp(one.text));
  if (promised.length) failures.push(`promised a call before a lead: ${promised.map((one) => JSON.stringify(one.text)).join(', ')}`);
  if (scenario.readBack && (!readBack.said || !readBack.correct || (readBack.ms ?? 0) > 8_000)) failures.push(`read-back: ${readBack.said ? `${readBack.ms} ms, ${readBack.correct ? 'right' : 'wrong'}` : 'never said'}`);

  const lead = session.leadCreatedAtTurn !== null;
  const callback = session.events.some((event) => event.type === 'CALLBACK_CREATED');
  const outcome = { expected: scenario.outcome, lead, callback, right: scenario.outcome === 'lead' ? lead : callback || lead };
  if (!outcome.right) failures.push(`outcome: expected ${scenario.outcome}, lead ${lead}, callback ${callback}`);

  const timings = session.events.filter((event) => event.type === 'TURN_TIMING').map((event) => event.payload as { fromLastSoundMs: Record<string, number | undefined>; ackPlayed?: number });
  const firsts = timings.map((one) => Math.min(...[one.fromLastSoundMs.firstFrameSent, one.ackPlayed].filter((ms): ms is number => typeof ms === 'number'))).filter(Number.isFinite);

  const transcript: string[] = [];
  const all = [...heard.map((one) => ({ at: one.at, who: 'R', text: `${one.text}${one.stopped ? ` [${one.stopped}]` : ''}` })), ...said.map((one) => ({ at: one.startedAt, who: 'C', text: one.text }))].sort((a, b) => a.at - b.at);
  // R lines are timed at their end (when the caller had heard them), C lines at their start.
  for (const one of all) transcript.push(`${String(Math.round((one.at - began) / 100) / 10).padStart(6)} ${one.who}: ${one.text}`);
  transcript.push(`(${hungUpByCaller ? 'caller hung up' : 'receptionist ended the call'})`);

  const usage = session.events.find((event) => event.type === 'AI_USAGE')?.payload as { transcriber?: { minutes?: number } } | undefined;
  // The audio rehearsal's counts, on the run's own journal, with where the caller really spoke and where the noise was.
  if (extras.labelModel) await labelLines(said.map((one) => ({ said: one.text })), extras.labelModel).catch(() => 0);
  const entries = (sink.last?.entries ?? []) as unknown as Entry[];
  const audioCounts = countCall(entries, { truth: { speech: spoke, noise: noise?.noise ?? [] }, kindOf: kindOfLine });
  const checks = await checkCaller(entries, extras.grader ?? null);
  const score: Score = {
    scenario: scenario.id,
    run,
    details,
    phone,
    askedTwice,
    askedKnown,
    silencesOver3s,
    notCaughtWithWords,
    readBack,
    outcome,
    medianFirstSoundMs: median(firsts),
    pass: failures.length === 0,
    failures,
    transcript,
    spend: { openrouterUsd: usageBefore !== null && usageAfter !== null ? usageAfter - usageBefore : null, deepgramMinutes: usage?.transcriber?.minutes ?? (Date.now() - began) / 60_000 },
    counts: audioCounts,
    checks,
    ...(noise ? { noise: noise.plan } : {}),
    values,
  };
  if (env.CASCADE_REHEARSAL_DIR) {
    mkdirSync(env.CASCADE_REHEARSAL_DIR, { recursive: true });
    writeFileSync(join(env.CASCADE_REHEARSAL_DIR, `${tag}-score.json`), JSON.stringify({ ...score, values, timings }, null, 2));
  }
  return score;
}

async function main(): Promise<void> {
  if (!process.env.CASCADE_REHEARSAL_LOGS) Logger.overrideLogger(['error']);
  const args = process.argv.slice(2);
  const runsAt = args.indexOf('--runs');
  const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 2;
  const parallelAt = args.indexOf('--parallel');
  const parallel = parallelAt >= 0 ? Number(args[parallelAt + 1]) : 2;
  // A value's place is skipped only when its flag was given: with no --parallel, the first name was dropped ("m n o" ran n and o).
  const ids = args.filter((arg, i) => !arg.startsWith('--') && !(runsAt >= 0 && i === runsAt + 1) && !(parallelAt >= 0 && i === parallelAt + 1));
  // The real calls kept as tests run when named (call-<call>), or all of them with --calls.
  const calls = callScenarios();
  const chosen = [...(ids.length ? [...SCENARIOS, ...calls].filter((one) => ids.includes(one.id)) : SCENARIOS), ...(args.includes('--calls') ? calls.filter((one) => !ids.includes(one.id)) : [])];
  const env = process.env;
  if (!env.OPENROUTER_API_KEY || !env.DEEPGRAM_API_KEY) throw new Error('The rehearsal needs OPENROUTER_API_KEY and DEEPGRAM_API_KEY in .env.');

  const turnModels = await TurnModels.load(resolve('.cache/models'), 2);
  const voice = new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.CASCADE_VOICE_ID || undefined });
  const bank = new LineBank(voice, createLineStore(env.AI_REALTIME_LINES_DIR || './.cache/realtime-lines', lineVoiceOf(voice.name)));
  await bank.make([...new Set([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...Object.values(FILLER_LINES).flat(), ...CLERK_LINES, GREETING])]);
  const callerModel = createTextModel({ provider: 'openrouter', openrouterApiKey: env.OPENROUTER_API_KEY, openaiModel: CALLER_MODEL });
  const callerVoice = new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY, model: env.CASCADE_VOICE_MODEL || undefined, voice: CALLER_VOICE });
  const grader = createTextModel({ provider: 'openrouter', openrouterApiKey: env.OPENROUTER_API_KEY, openaiModel: env.CASCADE_EXTRACT_MODEL || 'gpt-5.4-mini' });

  const spentBefore = await openrouterUsage(env.OPENROUTER_API_KEY);
  const jobs = chosen.flatMap((scenario) => Array.from({ length: runs }, (_, i) => ({ scenario, run: i + 1 })));
  const scores: Score[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      try {
        const score = await rehearse(job.scenario, job.run, turnModels, bank, callerModel, callerVoice, { grader });
        scores.push(score);
        console.log(`\n=== ${job.scenario.id}${job.run} ${job.scenario.name}: ${score.pass ? 'PASS' : 'FAIL'}${score.failures.length ? ` (${score.failures.join('; ')})` : ''}`);
        console.log(score.transcript.map((one) => `  ${one}`).join('\n'));
        if (score.checks) {
          console.log(`  checks: ${checksLine(score.checks)}`);
          for (const row of checksDetail(score.checks)) console.log(`  ${row}`);
        }
        console.log(`  REHEARSAL_SCORE ${JSON.stringify({ ...score, transcript: undefined, counts: undefined, values: undefined, checks: score.checks ? { ...score.checks, exchanges: undefined, detail: undefined } : undefined })}`);
      } catch (error) {
        console.log(`\n=== ${job.scenario.id}${job.run}: ERROR ${(error as Error).stack ?? String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));

  scores.sort((a, b) => a.scenario.localeCompare(b.scenario) || a.run - b.run);
  console.log('\nscenario run | pass | details right | phone | asked twice | asked known | silences>3s | not-caught | read-back | outcome | median first sound');
  for (const s of scores) {
    const right = Object.values(s.details).filter((one) => one === 'right').length;
    console.log(`  ${s.scenario}${s.run} | ${s.pass ? 'PASS' : 'FAIL'} | ${right}/${Object.keys(s.details).length} | ${s.phone} | ${s.askedTwice.length} | ${s.askedKnown.length} | ${s.silencesOver3s.length} | ${s.notCaughtWithWords} | ${s.readBack.said ? `${s.readBack.correct ? 'right' : 'wrong'} ${s.readBack.ms} ms` : '-'} | ${s.outcome.right ? 'right' : 'wrong'} | ${s.medianFirstSoundMs ?? '-'} ms`);
  }
  const spentAfter = await openrouterUsage(env.OPENROUTER_API_KEY);
  const usd = spentBefore !== null && spentAfter !== null ? spentAfter - spentBefore : Number.NaN;
  const minutes = scores.reduce((sum, s) => sum + s.spend.deepgramMinutes, 0);
  console.log(`\nspend: OpenRouter about $${usd.toFixed(3)} (the key's usage before and after; it can lag a minute), Deepgram ${minutes.toFixed(1)} min, about $${(minutes * DEEPGRAM_PER_MINUTE).toFixed(3)}`);
  process.exit(0);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}

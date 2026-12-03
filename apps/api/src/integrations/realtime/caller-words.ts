/**
 * What a line the caller spoke is, by its words alone: a detail to save, a
 * question to answer, a complaint, a check of the line, small talk, a line
 * cut off mid-sentence, or only a sound of listening.
 *
 * Cheap heuristics, no judge: the gateway uses this the moment the transcript
 * arrives, about 400 ms before the model's first audio, to tell the model in
 * the note what the caller just said and what kind of thing it is. The
 * contract that makes `toolChoice: 'none'` safe on a reply: a line that
 * carries ANY detail is `detail`, even if it also asks something.
 */

import { saysOnlyNoVehicle } from '../../conversation/no-vehicle';

import { FIRST_NAMES } from './first-names';

export type CallerWordsKind =
  | 'question'
  | 'complaint'
  | 'line_check'
  | 'small_talk'
  | 'unfinished'
  | 'backchannel'
  | 'asking_for_time'
  | 'detail'
  | 'unknown';

/** Kinds whose line the receptionist must reply to before anything else; none of them carries a detail. */
export const NEEDS_REPLY: readonly CallerWordsKind[] = ['question', 'complaint', 'line_check', 'small_talk', 'unfinished'];

/**
 * Words a caller says to show they are listening, not to take the floor.
 * Said while the receptionist is speaking, they need no reply.
 *
 * The `\b` after each word stops "mm+" splitting a long hum many ways: without
 * it, 28 m's and a word after took 58 ms and every extra m doubled it. It only
 * changes words run together with no space ("okok"), which no transcript has.
 */
const BACKCHANNEL =
  /^(?:(?:ok(?:ay)?|yes|yeah|yep|yup|yea|ya|yah|yeh|mm+|m+hm+|mm-?hmm?|uh-?huh|right|sure|alright|all right|got it|i see|go ahead|go on|fine|cool|great|perfect|thanks|thank you|okay then|please)\b[,.!?\s]*)+$/i;

/** True if `text` is only acknowledgement words. */
export function isBackchannel(text: string): boolean {
  return BACKCHANNEL.test(text.trim());
}

/**
 * "Hello?", "are you there?": the caller checking the line is still open.
 * Once they have heard the receptionist speak, the check is answered.
 */
const PRESENCE_CHECK =
  /^(?:(?:hello|hallo|hi|hey|hey there|you there|are you there|anyone there|is anyone there|still there|are you still there|can you hear me|do you hear me)[,.!?\s]*)+$/i;

export function isPresenceCheck(text: string): boolean {
  return PRESENCE_CHECK.test(text.trim());
}

/**
 * "Hold on, let me find the exit number": the caller asking for time. A
 * stranded caller walking to a sign is quiet for longer than seven seconds,
 * and was checked on and then hung up on while doing what they were asked.
 */
const ASKING_FOR_TIME =
  /\b(?:hold on|hang on|one (?:sec(?:ond)?|moment|minute)|(?:just|give me|gimme) (?:a|one) (?:sec(?:ond)?|moment|minute|min)|bear with me|let me (?:check|look|see|find|get|go|ask|have a look)|i(?:'ll| will) (?:check|look|find out|have a look|go and)|wait (?:a|one) (?:sec(?:ond)?|moment|minute)|please wait|stand by)\b/i;

export function isAskingForTime(text: string): boolean {
  return ASKING_FOR_TIME.test(text);
}

/** Letters, and the marks written on them, of any script but the Latin one. */
const OTHER_SCRIPT = /(?:(?!\p{Script=Latin})[\p{L}\p{M}])+/gu;

/**
 * A caller's line with everything not written in Latin script taken out, or
 * null when nothing is left of it. The transcriber is told the call is in
 * English, and takes that as a hint: on a real call (09ba2f2a) it wrote
 * "5522 ہائی وے" for "5522 Highway", the note quoted that to the model, and
 * the model saved it as the location. What it wrote in another script is not
 * what was said; the digits and the Latin words beside it are kept.
 */
export function inLatinScript(text: string): string | null {
  const kept = text
    .replace(OTHER_SCRIPT, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}]+|\s+(?=[\p{P}]*$)/gu, '')
    .trim();
  return /[\p{L}\p{N}]/u.test(kept) ? kept : null;
}

/** One letter or mark of any script but the Latin one: what OTHER_SCRIPT takes out, looked for once. */
const ANY_OTHER_SCRIPT = /(?!\p{Script=Latin})[\p{L}\p{M}]/u;

/**
 * Whether anything in a line is written in another script. `inLatinScript`
 * also tidies a line's spacing and the punctuation in front of it, so a line
 * that comes back from it changed is not, for that, a line it took anything
 * out of: "Okay  then" with two spaces was recorded as written in another
 * script.
 */
export function hasOtherScript(text: string): boolean {
  return ANY_OTHER_SCRIPT.test(text);
}

/**
 * "Um", "uh", "hmm": a sound of thinking with no word in it. The caller has
 * not finished and has asked nothing; the turn detector ends their turn on
 * the pause all the same ("Um" and then "5532" were two turns on a real call,
 * 09ba2f2a). Not with a question mark: "Hm?" and "Ah?" ask for the line again.
 */
const HESITATION = /^(?:(?:u+m+|u+h+m*|e+r+m*|h+m+|a+h+)\b[,.…\s-]*)+$/i;

export function isHesitation(text: string): boolean {
  return HESITATION.test(text.trim());
}

/** Sounds and lone small words a transcriber writes for a noise, a breath or a word begun and dropped. */
const NOISE_WORDS = new Set(['oh', 'ooh', 'ah', 'aw', 'eh', 'huh', 'hm', 'hmm', 'mm', 'uh', 'um', 'ugh', 'ow', 'whoa', 'wow', 'oops', 'the', 'a', 'an']);

/**
 * "Oh", "Ah", "The": a line with no word in it that could hold a detail or
 * say anything to reply to. On a real call (151e1a32 turn 6) "Oh" was quoted
 * to the model, a save was asked for after its reply, and the model saved a
 * tow the caller never asked for.
 */
export function isNoise(text: string): boolean {
  if (isHesitation(text)) return true;
  const tokens = normalise(text).toLowerCase().match(WORD);
  return !tokens || tokens.every((token) => NOISE_WORDS.has(token));
}

/**
 * Whether a caller's line has nothing in it for a save made after the reply
 * to it (the speak-first path's second reply, which must call a tool):
 * small talk, a check of the line, a question or a complaint, a line cut off,
 * a request for time, an acknowledgement, a noise. Asked to save after one of
 * those, the model saves something all the same: a tow after "Oh" (151e1a32)
 * and after "Thank you" (6cbdb924). Two lines are saved after all, as they
 * always were: "I already told you" (what they told is in the conversation,
 * and saved from it), and a "yeah" to a question a yes answers (whether it
 * moves, this number).
 */
export function nothingToSave(words: Pick<TurnReading, 'text' | 'kind'>, action: string | undefined): boolean {
  const { text, kind } = words;
  if (!text.trim() || isNoise(text)) return true;
  if (kind === 'question' || kind === 'complaint') return !saysAskedAlready(text);
  if (kind === 'backchannel') return !/^(?:ASK_VEHICLE_MOVABLE|CONFIRM_CALLBACK_NUMBER)$/.test(action ?? '');
  return kind === 'small_talk' || kind === 'line_check' || kind === 'unfinished' || kind === 'asking_for_time';
}

// ---- Detail cues ------------------------------------------------------------
//
// Any one of these makes the line a detail. They lean towards finding a detail:
// a line wrongly called a detail costs at most one tool call that saves
// nothing, while a detail called a question is sent with `toolChoice: 'none'`
// and is not saved on that turn. A plain statement with a detail no cue
// catches ("Dallas.") falls through to `unknown`, which restricts nothing.

/** A number of any kind: an exit, a mile marker, a house number, a phone number, a year. */
const DIGIT = /\d/;

const NUMBER_WORD =
  'zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|double|triple';
// "Oh" and "double" never start a number a caller reads out, and "oh, one second" is not one.
const FIRST_NUMBER_WORD =
  'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';

/**
 * A number said in words: two or more number words in a row ("five five five
 * one two", "twenty sixteen", "mile marker one eighteen"), a road word and a
 * number ("exit nine", "I ninety-five"), or a distance ("two miles past").
 * "One second" is none of these.
 */
const SPOKEN_NUMBER = new RegExp(
  `\\b(?:${FIRST_NUMBER_WORD})(?:[\\s-]+(?:${NUMBER_WORD}))+\\b` +
    `|\\b(?:exit|junction|marker|route|highway|interstate|i|gate)[\\s-]+(?:${NUMBER_WORD})\\b` +
    `|\\b(?:${FIRST_NUMBER_WORD})[\\s-]+(?:miles?|kilometers?|kilometres?|km|blocks?|exits?)\\b`,
  'i',
);

/**
 * Road and roadside words that only come up to say where the car is. Not when
 * they are what the caller is going to look for ("let me check the cross
 * street"): that line is the caller asking for time.
 */
const ROAD_WORDS =
  /(?<!\b(?:find|check|see|spot|read|look for|look at|looking for|looking at)\s(?:the|a|an|that|this)\s)\b(?:highway|freeway|interstate|motorway|expressway|turnpike|thruway|beltway|tollway|toll road|bypass|overpass|underpass|on-?ramp|off-?ramp|exit ramp|slip road|service road|frontage road|hard shoulder|shoulder|median|intersection|roundabout|crossroads?|cross street|parking lot|parking garage|parking deck|car park|gas station|petrol station|service station|truck stop|rest stop|rest area|service area|driveway|cul-de-sac|dual carriageway|bus stop|northbound|southbound|eastbound|westbound)\b/i;

/** "Main Street", "Preston Road", "Elm St": a named road. "The street" and "what road" name nothing. */
const NAMED_ROAD =
  /\b(?!(?:the|a|an|this|that|which|what|whatever|my|your|any|some|every|each|next|same|other|one|wrong|different|cross)\b)[a-z][\w'.-]*\s+(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|parkway|pkwy|highway|hwy|freeway|expressway|motorway|turnpike|pike|route|bypass)\b/i;

/** "Fifth Avenue", "the second exit". */
const ORDINAL_ROAD =
  /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth)\s+(?:street|st|avenue|ave|road|rd|exit)\b/i;

/** "Fifth and Main". Case-sensitive, so "a second and let me look" is not a corner. */
const ORDINAL_CORNER = /\b(?:[Ff]irst|[Ss]econd|[Tt]hird|[Ff]ourth|[Ff]ifth|[Ss]ixth|[Ss]eventh|[Ee]ighth|[Nn]inth|[Tt]enth)\s+and\s+[A-Z]/;

/** "Oak Drive", "Union Station", "Joe's Garage": a capitalised name and a place word. */
const CAPITALISED_PLACE =
  /\b[A-Z][a-z']+\s+(?:Drive|Way|Place|Court|Circle|Terrace|Trail|Square|Plaza|Mall|Center|Centre|Park|Station|Bridge|Market|Hospital|School|Church|Airport|Exit|Junction|Garage|Avenue|Street|Road|Lane|Boulevard)\b/;

/**
 * A preposition and a capitalised word: "on Preston", "at the Walmart", "near
 * Dallas". Transcripts capitalise names and places, not ordinary words, so
 * this is the cheapest way to see a place the lists below do not know.
 */
const NAMED_PLACE =
  /\b(?:at|on|near|off|in|by|to|from|outside|behind|past|onto|toward|towards|into|around|as far as)\s+(?:the\s+)?(?!(?:I|I'm|I'll|I've|I'd|OK|Okay|AI|English|Spanish|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|God)\b)[A-Z][\w'&-]*/;

/**
 * Where the car is, said by what is near it: "at the", "near the", "next
 * to", "in front of", "on the shoulder", "at home", a chain the caller can see.
 * "Look at the sign", "at the moment" and "by the way" place nothing.
 */
const LANDMARK = new RegExp(
  [
    "(?<!\\blook(?:ing|ed)? )\\bat the\\b(?! (?:moment|same|end|time|least|most|very|beginning|start)\\b)",
    '\\b(?:near|next to|in front of|across from|opposite|beside|right by|just past|close to)\\b',
    '\\b(?:behind|outside|past) the\\b',
    '\\bby the\\b(?! way\\b)',
    '\\bon the (?:road|street|highway|freeway|interstate|motorway|shoulder|side|corner|bridge|ramp)\\b',
    '\\boff (?:the )?(?:road|highway|freeway|interstate|exit|ramp|motorway)\\b',
    '\\b(?:side|middle|edge) of the (?:road|street|highway|freeway)\\b',
    '\\b(?:at|near|from) (?:home|work|school|church)\\b',
    '\\bin the (?:city|town|village|centre|center|suburbs|countryside|middle of nowhere|left lane|right lane|fast lane|lane)\\b',
    '\\b(?:downtown|uptown|city cent(?:er|re)|town cent(?:er|re)|middle of nowhere|out in the country)\\b',
    "\\b(?:walmart|costco|mcdonald'?s|starbucks|shell|exxon|chevron|mobil|texaco|home depot|lowe'?s|kroger|safeway|walgreens|cvs|wendy'?s|burger king|taco bell|dunkin'?|circle k|wawa|sheetz|quiktrip|buc-?ee'?s|flying j|kfc|subway|pizza hut|dairy queen|ikea|best buy)\\b",
  ].join('|'),
  'i',
);

/** Makes and models: a vehicle said by name. */
const MAKES_AND_MODELS: readonly string[] = [
  // Makes.
  'toyota|honda|suzuki|nissan|mazda|kia|hyundai|ford|chevy|chevrolet|gmc|dodge|chrysler|jeep|buick|cadillac|lincoln|tesla|bmw|beemer',
  'mercedes|benz|audi|volkswagen|vw|subaru|mitsubishi|lexus|acura|infiniti|volvo|porsche|jaguar|land rover|range rover|fiat|peugeot',
  'renault|citroen|skoda|opel|vauxhall|daihatsu|proton|isuzu|hino|freightliner|peterbilt|kenworth|mack|navistar|harley|yamaha|kawasaki',
  'ducati|changan|haval|geely|byd|saturn|pontiac|hummer|oldsmobile|scion|saab|rivian|polestar|maserati|ferrari|lamborghini|bentley',
  'rolls royce|alfa romeo|mini cooper',
  // Models, the common ones here and in the launch market (Mehran, Cultus).
  'civic|accord|corolla|camry|prius|highlander|tacoma|tundra|sienna|yaris|hilux|prado|land cruiser|vitz|mehran|alto|cultus|swift',
  'wagon r|mustang|explorer|ranger|bronco|silverado|malibu|tahoe|equinox|camaro|corvette|impala|cruze|altima|sentra|pathfinder|maxima',
  'elantra|sonata|santa fe|sportage|sorento|optima|jetta|passat|tiguan|outback|forester|impreza|wrangler|cherokee|durango|charger',
  'challenger|caravan|pacifica|odyssey|cr-?v|hr-?v|cybertruck|escalade|yukon|sierra',
];

/** Kinds of vehicle that say more than "car": a semi takes a heavy-duty truck. */
const KINDS_OF_VEHICLE: readonly string[] = [
  'suvs?|sedan|saloon|coupe|hatchback|convertible|minivan|pickups?|pick-up|semis?|eighteen[- ]wheeler|big rig|tractor[- ]trailer',
  'box truck|flatbed|lorry|motorcycle|motorbike|scooter|moped|trailer|camper|rv|motorhome|motor home|bus|station wagon|tractor',
  'forklift|rickshaw|limo|limousine|taxi|dump truck',
];

/** Makes, models and the specific kinds of vehicle: each one is something the towing team needs. */
const VEHICLE = new RegExp(`\\b(?:${[...MAKES_AND_MODELS, ...KINDS_OF_VEHICLE].join('|')})\\b`, 'i');

/**
 * A make or a model, and not only a kind of vehicle. "A pickup" answers the
 * vehicle question too, but what is asked after it is its make and model,
 * not the question named to follow an answer that has them.
 */
const NAMED_VEHICLE = new RegExp(`\\b(?:${MAKES_AND_MODELS.join('|')})\\b`, 'i');

/** Model names that are also everyday words count only as a vehicle: "a Ram", "my Focus". */
const VEHICLE_BY_NAME =
  /(?<=\b(?:[Aa]|[Aa]n|[Mm]y|[Tt]he|[Hh]is|[Hh]er|[Oo]ur|[Tt]heir)\s)(?:Ram|Mini|Focus|Fusion|Escape|Pilot|Rogue|Soul|Golf|Fit|Frontier|Expedition|Edge|City)\b/;

/**
 * "My car", "a truck": the caller's vehicle. "The car" and "your truck" point
 * back at something already said or at the tow truck ("when will the truck
 * get here?"), so they add nothing.
 */
const GENERIC_VEHICLE = /(?<!\b(?:the|that|this|your|tow|what|which|whose)\s)\b(?:cars?|trucks?|vans?|bikes?)\b/i;

/**
 * The service. Case-sensitive so a business name ("Joe's Towing", "Is this a
 * towing company?") is not a request, and "the tow" (the one already coming)
 * adds nothing.
 */
const TOW =
  /(?<!\b(?:the|[A-Z][\w']*)\s)\b[Tt]ow(?:s|ed|ing)?\b(?!\s+(?:company|companies|service|services|business|place|people|guys|yard)\b)/;

/** What is wrong, how the car is, and what the team needs to know: each a field the backend saves. */
const PROBLEM = new RegExp(
  '\\b(?:' +
    [
      'jump[- ]?start(?:s|ed|ing)?|a jump|jump (?:it|me|my|the)|boost|batter(?:y|ies)',
      'flat(?!\\s+(?:rate|fee|price|out)\\b)|tires?|tyres?|punctur(?:e|ed)|blow-?out|blew (?:a|out|up)',
      'lock-?out|locked (?:out|my|the|in)|keys? (?:are |is )?(?:locked|inside|in (?:the|my) car)|lost (?:my|the) keys?',
      "won'?t start|wouldn'?t start|will not start|doesn'?t start|does not start|didn'?t start|not starting|won'?t turn (?:on|over)",
      'dead|died|stall(?:ed|ing|s)?|overheat(?:s|ed|ing)?|smok(?:e|ing)|steam(?:ing)?|on fire|fire',
      'accident|crash(?:ed)?|collision|wreck(?:ed)?|totall?ed|rear-?ended|hit (?:a|an|by|the|some)|flipped|rolled over|spun out|slid (?:off|into)',
      'stuck|ditch|mud|snow|fuel|gas|petrol|diesel|ran out|out of gas|empty tank|winch(?:ed|ing)?',
      'broke down|broken down|break ?down|breakdown',
      "won'?t (?:move|drive|go|budge|roll|steer|shift)|can'?t (?:move|drive|roll|steer|shift)|cannot (?:move|drive|roll|steer)|doesn'?t (?:move|drive|roll|steer)|not moving",
      'engine|brakes?|transmission|alternator|radiator|starter|clutch|gearbox|axle|wheels?|leak(?:s|ing)?|coolant|check engine|warning light',
      'spare|bumper|windshield|airbags?|neutral|in park|parking brake|handbrake',
      'injur(?:ed|y|ies)|hurt|bleeding|ambulance|police|cops|unsafe|dangerous|safe|blocking|passengers?|cargo|wheelchair|gate code',
      'license plate|licence plate|plate number|registration',
    ].join('|') +
    ')\\b',
  'i',
);

/** "It still rolls", "the engine runs", "I don't know if it starts": whether the car can move. */
const MOVABLE =
  /\b(?:it|car|truck|vehicle|engine|van)(?:'s)?\b(?:\s+[\w']+){0,3}?\s+(?:roll|rolls|rolling|steer|steers|steering|drives?|driving|drivable|driveable|moves?|moving|runs|running|starts?|starting|turns? (?:on|over))\b/i;

/** "My name is", "my husband's name is Ali", "under the name": the caller giving a name. */
const NAME = /\bname(?:'s| is)\b|\bunder the name\b|\bspelled\b/i;

/**
 * "This is Sarah", "it's Mike", "I'm Ali": an introduction. Case-sensitive: the
 * transcript capitalises the name and nothing else after these words.
 */
const NAME_INTRO =
  /(?:\b[Tt]his is|\b[Ii]t's|\b[Ii]t is|\bI'm|\bI am|\b[Cc]all me|\b[Nn]ame's)\s+(?!(?:I|I'm|I'll|I've|I'd|OK|Okay|AI|A|An|The|Not|So|Just|Sorry|Hello|Hi|Hey|Yes|No|Yeah|Fine|Good|Great|Here|There|Still|Really|Very|Sure|What|Where|Why|How|Who|When|Which|That|This|It|It's|My|Your)\b)[A-Z][a-z'-]+/;

/**
 * "I just told you, it's big Michael Michael.": a complaint that gives the
 * answer again. Taken for a complaint alone, the reply to it is sent without
 * tools: on a real call (a0b7d66e) the caller was told sorry and asked their
 * name a third time, with the name in the very line being apologised for.
 */
const RESTATED_ANSWER =
  /\bi (?:just |already |literally |did )?(?:told|said|gave|tell)(?: it to)?(?: you)?(?: that| already| before| once)?[,.:;!]?\s+(?:it'?s|it is|my name(?: is|'s)|i'?m|i am|that'?s|the name(?: is|'s))\s+(?!not\b|still\b|just\b|sorry\b|what\b|why\b)\S+/i;

/** The callback number: "my number", "this number is fine", "call me back on". */
const PHONE =
  /\b(?:my|this|that|same|other|another|different|cell|mobile|work|home|landline|best|callback|call-back) (?:phone |cell |mobile )?number\b|\bnumber (?:i'm|i am) calling (?:from|on)\b|\bcall me (?:back )?(?:on|at)\b|\breach me (?:on|at)\b|\btext me\b|\bmy (?:cell|mobile|landline)\b/i;

/**
 * Urgency and who is with the car, the same words `risk.ts` reads from the
 * spoken line: "it's an emergency", "I've got kids in the car". Children who
 * are there, not children mentioned: "my kid is talking to me" is the caller
 * asking for time.
 */
const URGENCY =
  /\b(?:immediately|right now|right away|asap|a\.s\.a\.p|as soon as possible|urgent(?:ly)?|emergency|hurry|scared|in the dark|pitch black)\b|\b(?:kids?|children|baby|infant|toddler|elderly|pregnant)\b[^.?!]{0,25}\b(?:with me|with us|in the (?:car|vehicle|truck|van|back)|in my (?:car|truck|van)|here with|on board)\b|\b(?:i(?:'ve| have)(?: got)?|we(?:'ve| have)(?: got)?|there(?:'s| are| is)|i(?:'m| am) with) (?:a |an |my |our |two |three |some |the )?(?:kids?|children|baby|infant|toddler|pregnant)\b|\bpregnant\b/i;

/** Where the car should go: "take it to my mechanic", "the dealership". */
const DESTINATION =
  /\b(?:take|tow|bring|drop|haul|move|deliver|get) (?:it|her|him|them|the car|my car|the truck|my truck|the vehicle|my vehicle)\s+(?:to|off|at|home|back|over)\b|\bmy (?:house|home|place|work|office|apartment|job|mechanic|garage|shop|driveway|building)\b|\b(?:mechanic|dealership|dealer|body shop|repair shop|auto shop|tire shop|tyre shop|garage|junkyard|scrapyard|impound)\b/i;

/**
 * Two or three capitalised words and nothing else ("Mike Johnson.", "Grand
 * Prairie?"), or one with a question mark ("Dallas?"): a name or a place,
 * said as the answer to a question. The second form matters most: as a
 * question it would be sent with no tool.
 */
const PROPER_NOUNS = /^([A-Z][a-z'-]+)(?:\s+[A-Z][a-z'-]+){1,2}[.?!]*$/;
const PROPER_NOUN_ASKED = /^([A-Z][a-z'-]+)\?+$/;

/** Words that start a capitalised line without naming anything. */
const NOT_A_NAME = new Set(
  (
    'hello hallo hi hey okay ok yes yeah yep yup yea ya yah yeh no nope nah naw right sure alright fine cool great perfect thanks thank ' +
    'please mm mhm mm-hmm uh-huh hmm um uh oh ah wait sorry what why how who where when which whose huh pardon really seriously ' +
    'again now today tomorrow tonight soon later me you it that this here there anyone anybody someone somebody nothing everything ' +
    'anything nobody done ready good nice awesome excellent wonderful lovely brilliant understood gotcha exactly absolutely definitely ' +
    'maybe probably whatever well so and but or correct incorrect wrong true same both never always help stop listen look hold hang ' +
    "go continue excuse bye goodbye cheers wow oops ugh jeez geez man dude bro sir ma'am madam hurry honestly anyway eh hm i i'm " +
    'the a an my your is are was can could do does did will would should have has price cost time name number address location ' +
    // "It's travel.": a line the transcriber began with a capital, and the
    // name it went on to give written in lower case. Taken for a bare name,
    // "It's" was the name (real call 579edadd).
    "it's that's there's here's he's she's what's let's i'd i'll i've we're they're you're"
  ).split(' '),
);

const DETAIL_CUES: readonly RegExp[] = [
  DIGIT,
  SPOKEN_NUMBER,
  ROAD_WORDS,
  NAMED_ROAD,
  ORDINAL_ROAD,
  ORDINAL_CORNER,
  CAPITALISED_PLACE,
  NAMED_PLACE,
  LANDMARK,
  VEHICLE,
  VEHICLE_BY_NAME,
  GENERIC_VEHICLE,
  TOW,
  PROBLEM,
  MOVABLE,
  NAME,
  NAME_INTRO,
  RESTATED_ANSWER,
  PHONE,
  URGENCY,
  DESTINATION,
];

function carriesDetail(line: string): boolean {
  for (const cue of DETAIL_CUES) if (cue.test(line)) return true;
  const proper = PROPER_NOUNS.exec(line) ?? PROPER_NOUN_ASKED.exec(line);
  return proper !== null && !NOT_A_NAME.has((proper[1] ?? '').toLowerCase());
}

/**
 * A yes or a no at the start of a line answers the question the caller was
 * just asked ("No.", "Yeah it is", "No, that's not my number"), so it is a
 * detail. A bare "Yes." or "Okay." is only a backchannel: the model's normal
 * path handles it.
 */
const YES_NO_HEAD =
  /^(?:yes|yeah|yep|yup|yea|ya|yah|yeh|no(?! (?:one|way)\b)|nope|nah|naw|correct|incorrect|exactly|absolutely|definitely|certainly|of course|negative|affirmative|not really|not at all|not exactly|that'?s (?:right|correct|wrong|incorrect|not right|not correct|the one|not it|not the one|not my \w+)|that is (?:right|correct|wrong|not right|not correct)|it is|it isn'?t|it'?s not|it is not|it does|it doesn'?t|it can|it can'?t|it cannot|it will|it won'?t|it did|it didn'?t|i think so|i don'?t think so|i do not think so|i guess so|i guess not|i hope so|i believe so|i said (?:yes|yeah|yep|no|nope)|you got it|you'?ve got it|you have it|sure is|sure does|sure can)\b/i;

/** "No, but are you capable of helping me?": the no is not an answer, the rest is the line. */
const BUT = /^but\b[\s,.]*/i;

// ---- What a line is when it carries no detail ---------------------------------

/**
 * Only acknowledgement: the backchannel words, plus thanks and the like.
 * "Thank you so much" with nothing else is a backchannel.
 */
const ACKNOWLEDGEMENT =
  /^(?:(?:ok(?:ay)?|yes|yeah|yep|yup|yea|ya|yah|yeh|mm+|m+hm+|mm-?hmm?|uh-?huh|right|sure|alright|all right|got it|i see|go ahead|go on|fine|cool|great|perfect|thanks|thank you|okay then|please|thank you so much|thanks so much|thank you very much|thanks a lot|thanks a bunch|thanks again|thank you again|appreciate it|i appreciate (?:it|that|you)|much appreciated|no problem|no worries|sounds good|that works|will do|understood|gotcha|got you|i got you|awesome|excellent|wonderful|lovely|brilliant|nice|good|very good|okie dokie|cheers|sir|ma'am|buddy)\b[,.!?\s]*)+$/i;

/** Checks of the line the anchored helper does not take: "Hello, can you hear me okay?", "did I lose you?". */
const LINE_CHECK =
  /\b(?:can|could|do) you (?:still )?hear me\b|\bare you (?:still )?(?:there|with me)\b|\byou still (?:there|with me)\b|\bdid (?:i|we) (?:lose you|get cut off|get disconnected)\b|\b(?:any(?:one|body)|some(?:one|body)) (?:there|on the line)\b|\byou(?:'re| are) breaking up\b|\bis this thing on\b/i;

/**
 * The caller saying they are not being heard or answered. On the 12 Oct call
 * (6d1304af) "I asked you something else." got the next intake question, and
 * the caller hung up two turns later.
 */
const COMPLAINT = new RegExp(
  [
    '\\bcut(?:ting)? me off\\b',
    '\\bkeep (?:cutting|interrupting|asking|repeating|saying)\\b',
    '\\binterrupt(?:ing|ed)? me\\b',
    '\\bstop (?:interrupting|asking|repeating|talking over)\\b',
    '\\btalking over me\\b',
    '\\blet me (?:finish|talk|speak)\\b',
    '\\bnot listening\\b',
    '\\bare you (?:even )?listening\\b',
    '\\basked you\\b',
    '\\b(?:already|just) (?:told|said|gave|answered|asked)\\b',
    '\\byou (?:already|just) asked\\b',
    '\\bi told you\\b',
    '(?<!\\bthank )\\byou keep\\b',
    '\\bnot answering\\b',
    "\\b(?:didn'?t|did not|never|won'?t|don'?t|aren'?t|haven'?t) answer(?:ed|ing)?\\b",
    '\\banswer (?:my|the) question\\b',
    '\\byou(?:\'re| are) ignoring\\b',
    '\\bignoring (?:me|my|what)\\b',
    "\\bthat'?s not what\\b",
    '\\bnot what i (?:asked|said|meant)\\b',
    '\\bi said\\b',
    '\\bhow many times\\b',
    "\\b(?:not|doesn'?t|don'?t) mak(?:e|es|ing) (?:any )?sense\\b",
    '\\bmakes no sense\\b',
    "\\b(?:this|that)(?: is|'s) (?:ridiculous|frustrating|useless|annoying|stupid|crazy)\\b",
    '\\bwaste of (?:my )?time\\b',
    "\\byou(?:'re| are) (?:useless|annoying|rude|not getting it)\\b",
    '\\bnot helping\\b',
    '\\bsame question\\b',
    '\\brepeating yourself\\b',
    // Pushed along too fast (f2024525: "Don't need to be so rushy rushy.", "Goddamn, straight to the business.").
    "\\b(?:don'?t|do not|no) need to (?:be )?(?:so )?(?:rush|push|hurr)\\w*",
    '\\bso (?:rushy|rushed|pushy|pushed|direct|abrupt|impatient|rude|blunt)\\b',
    '\\bstraight (?:to|down to) (?:the )?business\\b',
    '\\b(?:too|so|very) (?:confrontational|aggressive|pushy|rude|blunt)\\b',
    '(?:^|\\byou (?:need to |should |gotta |have to )?)slow down\\b',
    "\\bwhat'?s the rush\\b",
    // Answered with the question turned back (f2024525: "You tell me" to "What's wrong with it?").
    '^(?:well,? )?you tell me\\b',
    // f2024525 turn 11: "Yeah, but you don't even know what car I have, what's wrong with it or anything."
    "\\byou (?:don'?t|do not) (?:even )?know (?:what|which|anything|where|who|how)\\b",
  ].join('|'),
  'i',
);

/**
 * A complaint about the service the company gave them, not about this call:
 * nobody came, nobody called back, they have been waiting. The one thing the
 * receptionist says sorry for, and once a call.
 */
const SERVICE_COMPLAINT = new RegExp(
  [
    "\\b(?:no ?one|nobody|no truck|no driver)\\b.{0,25}\\b(?:came|come|showed|shown|turned up|called|arrived|here)\\b",
    "\\b(?:never|didn'?t|did not|hasn'?t|has not|haven'?t) (?:came|come|show(?:ed)?(?: up)?|turn(?:ed)? up|arrived?|call(?:ed)?(?: me)? back|got a call)\\b",
    '\\b(?:been|still|was) waiting\\b',
    '\\bwaited (?:for )?(?:an?|one|two|three|four|five|\\d+|over|almost|half|so) ',
    '\\b(?:an?|one|two|three|four|five|\\d+) hours? (?:ago|now|already)\\b',
    '\\b(?:called|rang|phoned) (?:you|you guys|earlier|before|twice|three times|\\w+ times|already|this morning|an hour ago|yesterday)\\b',
    "\\byour (?:driver|truck|guy|company|service)\\b.{0,30}\\b(?:late|never|didn'?t|damaged|scratched|rude|overcharged|wrong)\\b",
    '\\b(?:overcharged|charged me (?:twice|too much|double))\\b',
    '\\b(?:damaged|scratched|dented) my\\b',
    '\\bwhere is (?:the|your|my) (?:truck|driver|tow)\\b',
  ].join('|'),
  'i',
);

export function isServiceComplaint(text: string): boolean {
  return SERVICE_COMPLAINT.test(normalise(text));
}

/**
 * Small talk, answered like a person ("How's the weather today?" on the 12
 * Oct call). "Are you a real person?" is here too: the honesty rules for the
 * answer live in the prompt; this only says it wants a person's answer.
 */
const SMALL_TALK = new RegExp(
  [
    "\\bhow (?:are|r) (?:you|ya|u)(?: (?:doing|doin'?|today|tonight|this|fine|day|morning|afternoon|evening|going|holding up|keeping|sir|ma'am|there|guys|all))*\\s*(?:[,.!?]|$)",
    "\\bhow (?:you|ya) doin'?g?\\b",
    "\\bhow(?:'s| is| has) (?:it going|everything|things|life|your day|your morning|your afternoon|your evening|your night|your week|the weather|work|business)\\b",
    "\\bhow(?:'re| are) things\\b",
    '\\bhow have you been\\b',
    "\\bwhat'?s up\\b(?! with)",
    "\\bwhat'?s new\\b",
    '\\bweather\\b',
    '\\bis it (?:raining|snowing|sunny|hot|cold|nice|windy|warm|cloudy)\\b',
    '\\b(?:are you|is this|is that|am i (?:talking|speaking) (?:to|with))(?: a| an)?(?: real| actual| live)? (?:robot|bot|machine|computer|recording|human|person|ai|a\\.i\\.|artificial intelligence|automated|real)\\b',
    "\\byou(?:'re| are)(?: a| an)? (?:robot|bot|machine|computer|ai)\\b",
    '\\bgood (?:morning|afternoon|evening)\\b',
    '\\bnice (?:to (?:meet|talk to) you|day)\\b',
    '\\bhave a (?:good|nice|great|lovely|blessed) (?:day|one|night|evening|weekend)\\b',
    "\\bhope you(?:'re| are) (?:well|doing well|good|having a good day)\\b",
    '\\bwhere are you from\\b',
    '\\bare you (?:busy|having a good day)\\b',
  ].join('|'),
  'i',
);

/** A question with no question form: "I don't understand", "I was wondering whether you…". */
const INDIRECT_QUESTION = new RegExp(
  [
    "\\bi (?:don'?t|do not) (?:understand|get it|follow)\\b",
    "\\bi'?m (?:confused|not following)\\b",
    '\\bwhat do you mean\\b',
    '\\bsay (?:that|it) again\\b',
    '\\brepeat (?:that|yourself|the question|it)\\b',
    '\\bcome again\\b',
    '\\bpardon\\b',
    "\\bi didn'?t (?:catch|get|hear|understand) (?:that|you|it|what you said)\\b",
    '\\bi (?:have|got) a question\\b',
    '\\b(?:quick|one more|another) question\\b',
    '\\bcan i ask\\b',
    '\\bi (?:was )?wonder(?:ing)? (?:if|whether|how|what|when|why)\\b',
    "\\bi(?:'d| would) like to know\\b",
    '\\bi (?:want|need) to know\\b',
    '\\btell me (?:what|how|when|where|why|who|if|whether)\\b',
    '\\b(?:talk|speak) (?:to|with) (?:a |an |the |your )?(?:real |actual |live )?(?:human|person|manager|operator|supervisor|owner|dispatcher|someone|somebody|anyone|anybody)\\b',
  ].join('|'),
  'i',
);

/** A line that opens like a question: a wh-word or an inverted auxiliary. */
const QUESTION_START =
  /^(?:what|where|when|why|how|who|whose|which|can|could|do|does|did|is|are|was|were|will|would|should|shall|have|has|may|might|am)\b/i;

/**
 * Sounds and discourse words a line opens with ("um", "okay so", "Now, what
 * kind of information…"). Stripped before the checks that read how a line
 * begins; each must be followed by more words.
 */
const LEADING_FILLER =
  /^(?:(?:u+m+|u+h+|uhm+|erm?|a+h+|o+h+|h+m+|m+|so|well|okay|ok|alright|all right|now|look|listen|and|but|like|sorry|wait|hello|hi|hey|right)\b[,.!?]*\s+)+/i;

// ---- A line cut off mid-sentence ---------------------------------------------
//
// On the 12 Oct call the caller's "Okay, so what happens if we try to" was cut
// off by the turn detector and answered with "Where is the vehicle right
// now?". The transcript then has no closing punctuation and ends on a word no
// sentence ends on. Transcripts of finished lines often lack the full stop
// too, so a line that ends on a content word ("I need a tow") is never
// unfinished.

/** Ends with a trailing comma, dash or ellipsis: the caller trailed off. */
const TRAILING_OFF = /(?:\.\.\.|\u2026|[,;:\u2013\u2014-])\s*$/;
const TERMINAL = /[.?!]["')\]]*$/;
const WORD = /[a-z0-9]+(?:['-][a-z0-9]+)*/g;

function words(list: string): ReadonlySet<string> {
  return new Set(list.split(' '));
}

/** Words no complete sentence ends on: articles, conjunctions, possessives, contracted subjects. */
const ALWAYS_OPEN = words(
  "the a an and but or nor if because cause cuz unless until whether than my your our their its i'm im we're you're they're he's " +
    "she's it's that's there's what's where's who's how's i'll we'll you'll they'll it'll he'll she'll that'll there'll i'd we'd you'd " +
    "they'd he'd she'd i've we've you've they've gonna wanna gotta um umm uh uhh uhm er erm just so",
);
/** "I think so", "even so": the only ways a sentence ends on "so". */
const SO_CLOSERS = words('think guess hope believe said say says do did not is told even');
/** Subject pronouns: "so we", "can I". Finished only after a form of "be" ("where am I", "where are they"). */
const NOMINATIVE = words('i we they he she');
const BE = words('am are is was were');
/** Forms of "be" a line can be cut off on: "the car is". */
const COPULA = words('am are is was were be been');
/** "That's where it is", "I don't know what the problem is": an embedded clause ends on "is". */
const CLAUSE_WORD = words('where what who how which whatever wherever whoever when why here there');
const PRONOUN = words('i you we they he she it that this there here');
/** Before "you" or "it" at the end, these mean a verb is still to come: "if you", "can it". */
const CLAUSE_OPENERS = words('and but or so if because cause when while until unless whether that what where how why who which once then');
const NON_BE_AUX = words(
  "do does did can could will would should shall may might must have has had don't doesn't didn't can't won't wouldn't couldn't shouldn't",
);
/** "Try to", "want to", "going to": an infinitive is still to come. */
const CATENATIVE = words(
  'try trying tried want wants wanted need needs needed have has had going got supposed able like liked love hope hoping plan ' +
    'planning meant ought used asked ask tell told decided start started begin began how where what when whether about wish expect ' +
    'expected seem seems seemed afraid',
);
/** "I'm on", "it's in": a place is still to come. "Come on", "turn it on" are finished. */
const PLACE_PREPOSITION = words('on in at off near');
const BEFORE_A_PLACE = words(
  "i'm im we're you're they're it's he's she's is are was were am be been i we it they he she that's there's still stuck parked " +
    'sitting stopped located standing waiting right just currently',
);
/** "The problem is that", "I think that": a clause is still to come. */
const THAT_LEAD = words('think thought said say says mean meant is was so guess believe hope sure told tell realize realise feel felt seems and but or because except now');
const TRY_LEAD = words('we you they i he she if and but when');
/** "Okay then", "see you then", "since then": finished. */
const THEN_CLOSERS = words('okay ok alright since by until till right fine well good you now back see');
/**
 * Words a question may end on ("who am I talking to?", "what's that for?")
 * but a statement may not ("I'm calling about"). Unfinished unless the line
 * opens like a question.
 */
const OPEN_UNLESS_ASKED = words('to of for with about from into onto like when what where how why who which');

function isUnfinished(line: string, stripped: string): boolean {
  if (TRAILING_OFF.test(line)) return true;
  if (TERMINAL.test(line)) return false;
  const tokens = line.toLowerCase().match(WORD);
  if (!tokens) return false;
  const last = tokens[tokens.length - 1] ?? '';
  const prev = tokens[tokens.length - 2] ?? '';
  if (ALWAYS_OPEN.has(last)) return !(last === 'so' && SO_CLOSERS.has(prev));
  if (NOMINATIVE.has(last)) return !BE.has(prev);
  if (last === 'you' || last === 'it') return CLAUSE_OPENERS.has(prev) || NON_BE_AUX.has(prev);
  if (COPULA.has(last)) return !PRONOUN.has(prev) && !endsInClause(tokens);
  if (last === 'to' && CATENATIVE.has(prev)) return true;
  if (PLACE_PREPOSITION.has(last)) return BEFORE_A_PLACE.has(prev);
  if (last === 'that') return THAT_LEAD.has(prev) && !QUESTION_START.test(stripped);
  if (last === 'try') return TRY_LEAD.has(prev);
  if (last === 'then') return !THEN_CLOSERS.has(prev) && !QUESTION_START.test(stripped);
  if (OPEN_UNLESS_ASKED.has(last)) return !QUESTION_START.test(stripped);
  return false;
}

/** A wh-word one to three words before the final "is": "where it is", "what the problem is". */
function endsInClause(tokens: readonly string[]): boolean {
  const n = tokens.length;
  for (let j = n - 3; j >= Math.max(0, n - 5); j--) if (CLAUSE_WORD.has(tokens[j] ?? '')) return true;
  return false;
}

/**
 * A line the transcriber closed with a mark though the caller was cut off.
 * It wrote "Okay, so what happens if we try to?" on one take and "...try
 * to." on the next, so the mark says nothing. Only the two endings no
 * finished sentence has are trusted against it: a word that always wants
 * another ("the", "and", "if"), or "to" after a verb that takes one ("try
 * to", "want to"). Short lines are left alone: "Can you?" is a question.
 */
function cutOffDespiteMark(line: string): boolean {
  const bare = line.replace(/[.?!]+$/, '').trimEnd();
  if (bare === line || /[.?!]/.test(bare)) return false;
  const tokens = bare.toLowerCase().match(WORD);
  if (!tokens || tokens.length < 5) return false;
  const last = tokens[tokens.length - 1] ?? '';
  const prev = tokens[tokens.length - 2] ?? '';
  if (last === 'to') return CATENATIVE.has(prev);
  return ALWAYS_OPEN.has(last) && !(last === 'so' && SO_CLOSERS.has(prev));
}

// ---- The classifier ----------------------------------------------------------

/** Curly apostrophes to straight ones, runs of space to one, ends trimmed. */
function normalise(text: string): string {
  return text.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * The kind of line `text` is. A line that carries any detail is `detail`,
 * whatever else it does, so the kinds in `NEEDS_REPLY` never carry one and a
 * reply to them can safely be sent with `toolChoice: 'none'`. Then, in order:
 * backchannel, line check, asking for time, complaint (it beats a question:
 * "Why do you keep cutting me off?"), small talk, question, unfinished,
 * unknown. Runs on every caller turn: regular expressions and set lookups only.
 */
export function classifyCallerWords(text: string): CallerWordsKind {
  const line = normalise(text);
  if (!line) return 'unknown';
  // "I don't have a car." names a car and gives no detail of any job. Taken
  // for a detail, the model was told to save it, and saved a tow (two real
  // calls). It is someone talking, to be replied to.
  if (saysOnlyNoVehicle(line)) return 'unknown';
  if (carriesDetail(line)) return 'detail';
  if (!ACKNOWLEDGEMENT.test(line) && !isBackchannel(line)) {
    const stripped = line.replace(LEADING_FILLER, '');
    const head = YES_NO_HEAD.exec(stripped);
    if (head) {
      const rest = stripped.slice(head[0].length).replace(/^[\s,.!?]+/, '');
      if (BUT.test(rest)) {
        const after = rest.replace(BUT, '');
        return after ? withoutDetail(after) : 'unfinished';
      }
      // "Yeah. So": the yes opens a sentence the caller has not finished. On a
      // real call (ca8243f5) they went on, after 1.1 s, "what do you guys
      // do?", and the receptionist had already answered the "Yeah. So".
      if (rest && isUnfinished(rest, rest.replace(LEADING_FILLER, ''))) return 'unfinished';
      // "Yeah, how's it going?": the yes is a greeting, and the line small
      // talk with nothing to save. Taken for a detail, the model was told to
      // save it first and tried to save it as a note (be577e89), and the
      // caller waited through that before hearing "Doing well".
      if (rest && SMALL_TALK.test(rest) && !carriesDetail(rest)) return 'small_talk';
      // "No, I asked you something else": the no pushes back, it answers nothing.
      if (!COMPLAINT.test(rest)) return 'detail';
    }
  }
  return withoutDetail(line);
}

/**
 * "What?", "Sorry?", "Pardon?": the caller did not catch what was said and
 * asks to hear it again. A bare "sorry" only with a question mark: "Sorry."
 * is an apology.
 */
const SAY_AGAIN =
  /^(?:(?:um+|uh+|oh|hmm+|sorry|i'?m sorry|excuse me)[,.!]*\s+)?(?:what|huh|pardon(?: me)?|excuse me|come again|say again|say that again|what was that|what did you say|what'?s that|i didn'?t (?:catch|hear|get) (?:that|you|it)|(?:can|could) you (?:repeat|say) that(?: again)?(?: please)?|repeat that(?: please)?|one more time|i can'?t hear you)[\s,.!?]*$/i;
const SORRY_ASKED = /^(?:i'?m )?sorry\s*\?+$/i;

/**
 * Whether the caller asks to hear again what the receptionist said. Not an
 * answer, nor a question of their own: the question they were asked is put
 * again, plainly, and is not counted as asked (`notCaught` in intake.ts).
 * On a real call (ca8243f5) two "What?"s were each counted as a try at
 * finding out what help the caller needed, and the receptionist had given
 * up on it before they said "My car is stuck".
 */
export function asksToHearAgain(text: string): boolean {
  const line = normalise(text);
  return SAY_AGAIN.test(line) || SORRY_ASKED.test(line);
}

const DOES_NOT_KNOW =
  /^(?:(?:no|nope|nah|um+|uh+|oh|well|honestly|sorry)[,.!\s]+)*(?:i(?:'m| am)? not (?:sure|certain)|not (?:sure|certain)|i (?:do not|don'?t|wouldn'?t) know|i dunno|dunno|don'?t know|(?:i(?:'ve| have)? )?(?:got )?no (?:idea|clue)|i can'?t (?:remember|recall|tell))(?:\s+(?:that|it|what it is|what kind|the (?:make|model|year)(?: (?:or|and) (?:the )?(?:make|model|year))?|off ?hand|exactly|honestly|really|sorry|actually|to be honest))*[\s,.!]*$/i;

/** The start of a line that says the caller does not know. */
const UNSURE_HEAD =
  /^(?:(?:no|nope|nah|yeah|um+|uh+|oh|hmm+|well|honestly|sorry|man|look)[,.!\s]+)*(?:i(?:'m| am)? (?:really |honestly )?not (?:too |so |really |quite )?(?:sure|certain)|not (?:too |so |really |quite )?(?:sure|certain)|i (?:really |honestly |just )?(?:do not|don'?t|wouldn'?t) (?:really |even |actually )?know|i dunno|dunno|don'?t know|(?:i(?:'ve| have)? )?(?:got )?no (?:idea|clue)|i can'?t (?:remember|recall|tell|say)|who knows|beats me|couldn'?t (?:tell|say))\b/i;
/** What may follow it and still say only that: what they do not know, in so many words. */
const UNSURE_OF = /^(?:[\s,]+(?:what|where|which|who|how|if|whether|about|the|my|that|exactly|really|honestly|off ?hand|to be honest|right now|for sure|sorry|man)\b[^,.;!?]*)?[\s.!?,]*$/i;
/**
 * What makes it something else: not knowing what the receptionist means or
 * what it will cost is a question, and a place named after it is an answer
 * ("I don't know the address, near the Walmart").
 */
const NOT_ABOUT_THE_ANSWER = /\b(?:you|your|you're|cost|costs|price|much|long|soon|near|next to|across|behind|outside)\b/i;

/**
 * "I'm not sure.", "I don't know what's going on with the car.", "No idea,
 * honestly.": the caller has answered the question on the table, and the
 * answer is that they do not know. Wider than `saysDoesNotKnow`, which knows
 * the vehicle question's own words: here anything they name as not known
 * counts ("I don't know where I am"). Not a line that goes on to say
 * something ("I don't know, it's not starting", "not sure, but it's a Honda").
 */
export function saysUnsure(text: string): boolean {
  const line = normalise(text);
  const head = UNSURE_HEAD.exec(line);
  if (!head) return saysDoesNotKnow(text);
  const rest = line.slice(head[0].length);
  return UNSURE_OF.test(rest) && !/\bbut\b/i.test(rest) && !NOT_ABOUT_THE_ANSWER.test(rest);
}

/**
 * "What did I just say?", "Why are you asking me that again?", "I already
 * told you.": the caller has answered the question on the table, as far as
 * they are concerned, and is being asked it again. On a real call (d16a64b4)
 * each of those was met with a sentence and then the same question. The
 * question is not put again: what is saved is said back, and the call moves
 * on to the next thing missing (`saidAlready` in intake.ts).
 */
const ASKED_ALREADY =
  /\bwhat did i (?:(?:just|literally) )*(?:say|tell you)\b(?! wrong)|\bwhy (?:are|do|did|would) you (?:keep )?ask(?:ing|ed)?\b.{0,20}\bagain\b|\bwhy (?:do|did) you (?:keep asking|ask(?: me)? (?:that|this|it)\b)|\bi (?:just|already|literally)(?: just)? (?:told you|said (?:that|it|so)\b|said[\s.!?]*$|answered(?: that| you| it)?[\s.!?]*$)|\bi(?:'ve| have) (?:just |already )(?:told you|said (?:that|it|so)|answered(?: that| you| it)?[\s.!?]*$)|\byou (?:just|already) asked\b|\b(?:the )?same question\b|\bhow many times (?:do|have|must|am|are|did)\b|\bstop asking\b|\bas i said\b|\blike i said\b/i;

/**
 * "Why do you need my name?", "Why are you asking me so directly where I
 * am?", "What's that for?": the caller asks why a detail is wanted. Answered
 * with the reason first (`reasonFor` in action-note.ts). On a real call
 * (f2024525 turn 11) the second was met with "Understood. What's the make
 * and model of the car?".
 */
const ASKS_WHY =
  /\bwhy (?:do|does|did|are|would|should|is) (?:you|ya|u|it|that)\b.{0,40}\b(?:need|want|ask|asking|asked|matter|matters|know|for)\b|\bwhy (?:do|does) (?:it|that) matter\b|\bwhat(?:'s| is| do you need| does it matter)\b.{0,20}\b(?:that|it|this) for\b|\bwhat for\b|\bwhy (?:my|the) (?:name|number|location|address|car)\b/i;

export function asksWhy(text: string): boolean {
  return ASKS_WHY.test(normalise(text));
}

/** What a why-question is about by its own words, as the action that asks for it; null when it names nothing. */
export function whyAbout(text: string): string | null {
  const line = normalise(text).toLowerCase();
  if (/\b(?:where|location|address|located)\b/.test(line)) return 'ASK_LOCATION';
  if (/\b(?:name)\b/.test(line)) return 'ASK_CUSTOMER_NAME';
  if (/\b(?:number|phone)\b/.test(line)) return 'ASK_CALLBACK_NUMBER';
  if (/\b(?:make|model|year|what car|which car|kind of car|vehicle)\b/.test(line)) return 'ASK_VEHICLE';
  if (/\b(?:what'?s wrong|problem|move|moves|roll|drive)\b/.test(line)) return 'ASK_VEHICLE_CONDITION';
  return null;
}

export function saysAskedAlready(text: string): boolean {
  const line = normalise(text);
  // Not a line that says it again ("I already told you, it's a Civic"): that one is an answer, and is saved.
  return ASKED_ALREADY.test(line) && !carriesDetail(line);
}

/**
 * "I'm not sure.", "No, I don't know.": the caller has answered the question,
 * and the answer is that they do not know. Only a line that says nothing
 * else: "I don't know, it's not starting" tells what is wrong.
 */
export function saysDoesNotKnow(text: string): boolean {
  return DOES_NOT_KNOW.test(normalise(text));
}

/** What a line with no detail and no yes-or-no answer is. */
function withoutDetail(line: string): CallerWordsKind {
  // Asked to hear it again: a question, to be answered by putting the last one again.
  if (asksToHearAgain(line)) return 'question';
  if (ACKNOWLEDGEMENT.test(line) || isBackchannel(line)) return 'backchannel';
  if (isPresenceCheck(line) || LINE_CHECK.test(line)) return 'line_check';
  if (isAskingForTime(line)) return 'asking_for_time';
  if (COMPLAINT.test(line)) return 'complaint';
  if (SMALL_TALK.test(line)) return 'small_talk';
  const stripped = line.replace(LEADING_FILLER, '');
  // The transcriber ends a line that sounds like a question with '?' even when
  // the caller was cut off: a live check heard "Okay, so what happens if we
  // try to?", and the receptionist tried to answer it. A longer line whose
  // last word no sentence ends on is unfinished, whatever mark follows it. A
  // short one ("Can you?", "Is it?") is a question as it stands.
  if (cutOffDespiteMark(stripped)) return 'unfinished';
  if (stripped.includes('?')) return 'question';
  if (isUnfinished(line, stripped)) return 'unfinished';
  if (INDIRECT_QUESTION.test(line) || QUESTION_START.test(stripped)) return 'question';
  return 'unknown';
}

// ---- Yes or no to the question pending -----------------------------------------
//
// The rules' stand-in for the judge's "does the caller confirm / correct". The
// backend acts on a clear yes by itself (it completes the request on one), so
// only a line that is nothing but a yes counts as one. Anything the words
// cannot settle is left to the model, as it was before there was a judge.

/** How a line answers a yes-or-no question, when its words make that plain. */
export type YesNo = 'yes' | 'no' | 'yes_but';

/** A head that says no: "no", "that's wrong", "it's not", "I don't think so". */
const NEGATIVE_HEAD = /\b(?:no|nope|nah|naw|not|incorrect|wrong|negative|cannot)\b|n'?t\b/i;

/** One to three words, the first capitalised, and nothing else: "Mike.", "Big Michael", "Sarah Jones". */
const BARE_NAME = /^[A-Z][\p{L}'-]+(?:\s+[\p{L}'-]+){0,2}[.!]?$/u;

/** "My name is Ali", "the name's Ali", "it's under Ali": the words after them are the name. */
const NAME_GIVEN = /\b(?:[Mm]y name is|[Mm]y name's|[Tt]he name is|[Tt]he name's|[Nn]ame's|[Uu]nder the name(?: of)?|[Tt]his is|[Ii]t's|[Ii]t is|I'm|I am|[Cc]all me)\s+([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+)?)/u;

/**
 * The name in a caller's answer to "who am I speaking with?", by the words
 * alone, or null when the line does not plainly give one. For the backend's
 * net (`nameFromSpeech` in intake.ts), when nobody else saved the answer:
 * "My name is Ali." and "Michael." give a name; "It's a Honda City." and
 * "Yes." do not. Two words at most, and only words the transcript wrote with
 * a capital, or a name spelled out ("T-R-E-V-O-R." is "Trevor"). A word in
 * capitals throughout is a name written as spelled: "TREVOR" is "Trevor".
 */
export function nameIn(text: string): string | null {
  const line = text.trim();
  if (!line || line.includes('?')) return null;
  const spelled = spelledName(line);
  if (spelled) return spelled;
  if (!givesAName(normalise(line))) return null;
  const given = NAME_GIVEN.exec(line)?.[1];
  const name = given ?? (BARE_NAME.test(line) ? line.replace(/[.!]$/, '') : null);
  if (!name) return null;
  const words = name.split(/\s+/).filter((word) => /^\p{Lu}/u.test(word)).slice(0, 2);
  if (words.length === 0 || NOT_A_NAME.has(words[0]!.toLowerCase())) return null;
  // Initials ("TJ") keep their capitals.
  return words.map((word) => (word.length > 2 && word === word.toUpperCase() ? word.charAt(0) + word.slice(1).toLowerCase() : word)).join(' ');
}

/**
 * Whether `text` reads as the answer to the question asked under `action`,
 * by its words alone. Deliberately narrow: it decides whether the next
 * question may be asked before the answer is saved (the gateway's
 * speak-first path), and a line that is not the answer must go the ordinary
 * way, saved first. Never true for a line that asks something, or a long one.
 */
export function answersQuestion(action: string, text: string): boolean {
  const line = normalise(text);
  if (!line || line.includes('?') || line.split(' ').length > 14) return false;
  if (saysOnlyNoVehicle(line) || isHesitation(line) || COMPLAINT.test(line)) return false;
  switch (action) {
    case 'ASK_VEHICLE':
      // Only an answer with a make or model in it: the question named to
      // follow the vehicle is the one for that answer. "A pickup" is saved
      // first, and its make and model are asked for.
      return NAMED_VEHICLE.test(line) || VEHICLE_BY_NAME.test(line);
    case 'ASK_VEHICLE_CONDITION':
      return PROBLEM.test(line);
    case 'ASK_VEHICLE_MOVABLE': {
      const answer = readYesNo(line);
      return MOVABLE.test(line) || answer === 'yes' || answer === 'no';
    }
    case 'ASK_CUSTOMER_NAME': {
      // Only a name that can be said back: one that did not come through as a name is asked to be spelled.
      const answer = nameAnswer(line);
      return answer !== null && answer !== 'unclear';
    }
    default:
      return false;
  }
}

/**
 * Whether a line the caller spoke can give the backend's word readers a
 * detail (`readWords` in intake.ts). Not a question or a complaint, unless a
 * sentence of it that is neither answers the question pending (`action`):
 * on a real call (f2024525 turn 11) "you don't even know what car I have"
 * was read as the answer to the vehicle question, and "car" saved. "It's a
 * Honda. Why do you need it?" still gives its Honda.
 */
export function givesDetail(text: string, action: string | undefined): boolean {
  const kind = classifyCallerWords(text);
  if (kind !== 'question' && kind !== 'complaint') return true;
  if (!action) return false;
  return normalise(text)
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => !sentence.includes('?') && !COMPLAINT.test(sentence) && completeAnswer(action, sentence));
}

/** A house number and then a named road: "5532 Big River Drive", "at 3114 Holloway Street". A number alone, or a road alone, is half of one. */
const NUMBER_AND_ROAD =
  /\b\d{1,6}\s+(?:[a-z][\w'.-]*\s+){0,4}?(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|drive|dr|way|court|ct|place|pl|circle|terrace|trail|parkway|pkwy|highway|hwy|route)\b/i;

/**
 * Whether what the caller said is the whole of an answer to the question
 * they were asked (`action`): nothing more of it is to be waited for.
 *
 * The turn detector ends a turn on a pause, and a caller who is still
 * thinking is given a moment to go on (AI_REALTIME_PATIENCE_MS). That moment
 * was given by the question alone: on a real call (4dbce454) "Jacob", "No."
 * and "It's a SUV." each waited 600 ms that nothing could have filled, on 10
 * turns of 17. Here it is the answer that says whether there may be more.
 *
 * An answer is whole when it holds what its question asks for, as the word
 * lists already know it: a yes or a no with nothing after it, "I don't
 * know", a name, a make or model or a kind of vehicle, what is wrong, what
 * help is wanted, a house number with its road, a telephone number in full.
 * "I am in 70" has a number and no road; "It's a" names nothing: those are
 * not whole, and wait as before. A sentence that breaks off (`isUnfinished`)
 * is never whole, whatever is in it.
 *
 * Whole is not the same as heard right. "Jacob." is a whole answer whether or
 * not it is what the caller said: whether a transcript can be trusted is
 * another question, asked elsewhere (`readTurn`), and nothing here answers it.
 */
/** The questions answered with a detail, in the caller's own words: never with a bare yes or no. */
const ASKS_FOR_A_DETAIL: ReadonlySet<string> = new Set([
  'ASK_CUSTOMER_NAME',
  'ASK_VEHICLE',
  'ASK_VEHICLE_DETAIL',
  'ASK_VEHICLE_CONDITION',
  'ASK_SERVICE_TYPE',
  'ASK_LOCATION',
  'ASK_LOCATION_DETAIL',
  'ASK_CALLBACK_NUMBER',
]);

export function completeAnswer(action: string, text: string): boolean {
  const line = normalise(text);
  if (!line || line.includes('?') || isHesitation(line)) return false;
  if (isUnfinished(line, line.replace(LEADING_FILLER, ''))) return false;
  const answer = readYesNo(line);
  // "Yes.", "No.", "Yeah, that's right.": said, and done, where a yes or a no
  // is what was asked for. To "Where are you right now?" it is no answer at
  // all, and whoever said it has not begun theirs: on a real call (ada4611e)
  // a muttered "No." was taken as whole, the reply to it was asked for at
  // once, and it came out over the address the caller then gave.
  if ((answer === 'yes' || answer === 'no') && line.split(' ').length <= 4) return !ASKS_FOR_A_DETAIL.has(action);
  if (saysDoesNotKnow(line)) return true;
  switch (action) {
    case 'ASK_CUSTOMER_NAME': {
      const given = nameAnswer(line);
      return given !== null && given !== 'unclear';
    }
    case 'ASK_VEHICLE':
    case 'ASK_VEHICLE_DETAIL':
      return VEHICLE.test(line) || VEHICLE_BY_NAME.test(line);
    case 'ASK_VEHICLE_CONDITION':
      return PROBLEM.test(line);
    case 'ASK_SERVICE_TYPE':
      return TOW.test(line) || PROBLEM.test(line);
    case 'ASK_LOCATION':
    case 'ASK_LOCATION_DETAIL':
      return NUMBER_AND_ROAD.test(line);
    case 'ASK_CALLBACK_NUMBER':
      return (line.match(/\d/g) ?? []).length >= 10;
    default:
      return false;
  }
}

/**
 * Whether a line reads as the caller giving a name, by its form: "My name is
 * Ali", "It's Mike", "Michael.", but not "Yes.", "Okay." or "It's travel.",
 * whose name is in lower case. Says nothing of whether the name is one.
 */
function givesAName(line: string): boolean {
  if (!line || line.split(' ').length > 14 || isHesitation(line) || COMPLAINT.test(line)) return false;
  if (NAME.test(line) || NAME_INTRO.test(line)) return true;
  const first = (BARE_NAME.exec(line)?.[0] ?? '').split(/\s+/)[0]?.replace(/[.!]$/, '').toLowerCase();
  return Boolean(first) && !NOT_A_NAME.has(first!) && !isBackchannel(line) && readYesNo(line) === null;
}

/**
 * A name spelled out letter by letter, as the name: "T-R-E-V-O-R",
 * "T R E V O R", "t. r. e. v. o. r.", "It's T-R-E-V-O-R." are "Trevor". The
 * longest run of single letters, three at least: two are initials ("TJ"),
 * which a caller says as a name. Null when there is none.
 */
export function spelledName(text: string): string | null {
  let best: string[] = [];
  let run: string[] = [];
  // "T as in Tom": the letter.
  const letters = normalise(text).replace(/\b(\p{L})\s+as in\s+\p{L}+/giu, '$1');
  for (const token of letters.split(/[\s.,;:!?-]+/)) {
    if (/^\p{L}$/u.test(token)) {
      run.push(token);
      if (run.length > best.length) best = [...run];
    } else if (token) {
      run = [];
    }
  }
  if (best.length < 3) return null;
  const word = best.join('').toLowerCase();
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Whether `word` is a known first name (`FIRST_NAMES`), accents, apostrophes and case aside: "Zoë", "D'Angelo", "Mary-Jane". */
export function isFirstName(word: string): boolean {
  const plain = (part: string) =>
    part
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/['’]/g, '')
      .toLowerCase();
  return FIRST_NAMES.has(plain(word).replace(/-/g, '')) || word.split('-').some((part) => part !== '' && FIRST_NAMES.has(plain(part)));
}

/**
 * "It's travel.", "My name is tavern": the words a caller gives a name with,
 * and one or two words after them that the transcriber did not write as a
 * name. "My name is" is followed by a name whatever comes next; "it's" and
 * "this is" only by a word that could be one ("It's urgent." is not).
 */
const NAME_ATTEMPT_STRONG = /^(?:(?:yeah|yes|okay|ok|um+|uh+|so|oh|well|sure)[,.]?\s+)*(?:my name is|my name's|the name is|the name's|name's|call me)\s+(\p{L}[\p{L}'-]*)(?:\s+\p{L}[\p{L}'-]*){0,2}[.!]?$/iu;
const NAME_ATTEMPT_WEAK = /^(?:(?:yeah|yes|okay|ok|um+|uh+|so|oh|well|sure)[,.]?\s+)*(?:it'?s|it is|this is)\s+(\p{L}[\p{L}'-]*)(?:\s+\p{L}[\p{L}'-]*)?[.!]?$/iu;
/** Words after "it's" that describe something rather than name anyone. */
const NOT_A_NAME_AFTER_IT =
  /^(?:for|about|from|on|in|at|to|with|not|just|still|only|urgent|important|broken|stuck|dead|gone|over|off|done|late|cold|dark|raining|bad|okay|fine|good|great|here|there|me|him|her|them|us|mine|his|hers|ours|theirs)$/i;

/** A caller's answer to "who am I speaking with?", as `nameAnswer` reads it. */
export type NameAnswer = { name: string; spelled: boolean } | 'unclear' | null;

/**
 * What a line said in answer to the name question gives.
 *
 *  - `{ name }`: a name the receptionist can say back. Spelled out
 *    ("T-R-E-V-O-R."), or written as a name (`nameIn`) with a known first
 *    name in it (`isFirstName`): "My name is Trevor.", "Trevor Smith.",
 *    "It's Priya.", "Big Michael".
 *  - `'unclear'`: an attempt at a name that did not come through as one. On a
 *    real call (579edadd) "It's Trevor" was written "It's travel.", "It's
 *    terrible." and "It's Tavern.", and the receptionist said "Travel, got it"
 *    and "Okay, Tavern". A person on the phone asks them to spell it. A real
 *    name missing from the list is asked to be spelled too, which costs a
 *    turn and puts nothing wrong on the lead.
 *  - null: no name in it at all (a question, a yes, "hold on", a refusal):
 *    the other rules deal with the line.
 */
export function nameAnswer(text: string): NameAnswer {
  const line = normalise(text);
  if (!line || line.includes('?')) return null;
  const spelled = spelledName(line);
  if (spelled) return { name: spelled, spelled: true };
  const name = nameIn(line);
  // Either word: "Big Michael", "Trevor Smith".
  if (name) return name.split(' ').some(isFirstName) ? { name, spelled: false } : 'unclear';
  if (NAME_ATTEMPT_STRONG.test(line)) return 'unclear';
  const after = NAME_ATTEMPT_WEAK.exec(line)?.[1];
  return after && !NOT_A_NAME.has(after.toLowerCase()) && !NOT_A_NAME_AFTER_IT.test(after) ? 'unclear' : null;
}

/** A yes said with doubt is not one the backend can complete a request on. */
const HEDGED_YES = /^(?:i think so|i guess so|i hope so|i believe so)$/i;

/** "No problem", "no worries": not an answer to anything. */
const NOT_A_NO = /^no (?:problem|worries|rush|hurry|doubt|need|thanks|thank you)\b/i;

/**
 * Words that add nothing to a yes: "Yes, that's all correct, thank you",
 * "Yeah, that's my number". A line made only of these, after a yes, is a
 * clear yes; after a no ("No, no, that's right") it is not a clear no.
 */
const AFFIRMATIVE_ONLY =
  /^(?:(?:yes|yeah|yep|yup|yea|ya|yah|yeh|ok(?:ay)?|alright|all right|right|sure|correct|exactly|absolutely|definitely|certainly|perfect|great|good|fine|cool|thanks|thank you|please|sir|ma'am|indeed|of course|uh-?huh|mm-?hmm?|m+hm+|that'?s (?:all )?(?:right|correct|it|good|fine|perfect|great|me)|that is (?:all )?(?:right|correct)|it is|it'?s (?:all )?(?:right|correct|good|fine)|(?:it'?s |that'?s )?(?:all|everything) (?:is )?(?:correct|right|good|fine)|everything'?s (?:correct|right|good|fine)|that'?s (?:my|the) (?:number|one|best number|right number)|(?:this|that) (?:number|one)(?: is (?:fine|good|best|right))?|sounds (?:good|right|great|perfect|about right)|looks (?:good|right)|you got it|you'?ve got it|that works|spot on|no problem|no worries)\b[,.!?\s]*)+$/i;

/** Among those, the ones that say yes on their own. "Okay." and "Uh-huh." may only be listening. */
const STRONG_YES =
  /\b(?:yes|yeah|yep|yup|yea|ya|yah|yeh|sure|correct|exactly|absolutely|definitely|certainly|perfect|of course|all good|spot on|that'?s (?:all )?(?:right|it|me)|that is (?:all )?right|it is|sounds (?:good|right|great|perfect)|you(?:'ve)? got it)\b/i;

/**
 * Whether `text` answers a yes-or-no question, by its words alone: `yes`
 * only when the line is nothing but a yes ("Yes.", "Yeah, that's all
 * correct", "It is"); `no` for a no or a correction ("No.", "That's wrong",
 * "No, it's 555 0199"); `yes_but` for a yes that goes on to something else
 * ("Yes, but how long will it take?"), which confirms nothing yet. Null when
 * the words do not say.
 */
export function readYesNo(text: string): YesNo | null {
  const line = normalise(text);
  if (!line) return null;
  const stripped = line.replace(LEADING_FILLER, '');
  if (NOT_A_NO.test(stripped)) return null;
  const head = YES_NO_HEAD.exec(stripped);
  if (!head) {
    // "Sounds good.", "Perfect, thank you.": a yes with no yes-word up front.
    return AFFIRMATIVE_ONLY.test(stripped) && STRONG_YES.test(stripped) ? 'yes' : null;
  }
  const said = head[0];
  const rest = stripped.slice(said.length).replace(/^[\s,.!?]+/, '');
  if (HEDGED_YES.test(said)) return null;
  if (NEGATIVE_HEAD.test(said)) {
    // "No, no, that's right": the no waves something off, it does not answer.
    const after = rest.replace(/^(?:no\b[\s,.!]*)+/i, '');
    return after && AFFIRMATIVE_ONLY.test(after) ? null : 'no';
  }
  // The head reads "it is" in "it is not": the not is what was said.
  if (/^(?:it|that)\b/i.test(said) && /^not\b/i.test(rest)) return 'no';
  if (!rest || AFFIRMATIVE_ONLY.test(rest)) return 'yes';
  if (BUT.test(rest) || /\bbut\b/i.test(rest) || rest.includes('?')) return 'yes_but';
  return null;
}

/** Words two transcribers write two ways, by the one form they are compared in. */
const ONE_SPELLING: Readonly<Record<string, string>> = {
  // "St" is Saint or Street, and which is not a difference anyone can hear: all three are one word here.
  ...{ saint: 'st', street: 'st', avenue: 'ave', av: 'ave', road: 'rd', boulevard: 'blvd', drive: 'dr', lane: 'ln', court: 'ct', place: 'pl' },
  ...{ highway: 'hwy', interstate: 'i', route: 'rt', rte: 'rt', north: 'n', south: 's', east: 'e', west: 'w', mount: 'mt', and: '&' },
  ...{ okay: 'ok', yeah: 'yes', yep: 'yes', yup: 'yes', ya: 'yes', nope: 'no', nah: 'no', gonna: 'going', wanna: 'want', cannot: "can't" },
  ...{ zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' },
  ...{ eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19' },
  ...{ twenty: '20', thirty: '30', forty: '40', fifty: '50', sixty: '60', seventy: '70', eighty: '80', ninety: '90' },
  ...{ first: '1', second: '2', third: '3', fourth: '4', fifth: '5', sixth: '6', seventh: '7', eighth: '8', ninth: '9', tenth: '10' },
  ...{ eleventh: '11', twelfth: '12', thirteenth: '13', fourteenth: '14', fifteenth: '15', sixteenth: '16', seventeenth: '17', eighteenth: '18' },
  ...{ nineteenth: '19', twentieth: '20', thirtieth: '30', fortieth: '40', fiftieth: '50' },
};

/**
 * A line as it is compared with another reading of the same sound: no case,
 * no punctuation, and one spelling for each thing transcribers write two
 * ways. "St" against "Saint" against "Street", "73rd" against
 * "seventy-third", "I-95" against "I 95", "Okay" against "OK", "5th" against
 * "Fifth". On real calls each of those made two readings of one answer, and
 * the caller was asked "Sorry, where was that?" for an address both
 * transcribers had right (7a0baa79: "173rd" and "1 73rd"; d16a64b4: "St" and
 * "Saint").
 */
export function comparable(text: string): string[] {
  const words = normalise(text)
    .toLowerCase()
    .replace(/\b(i|you|we|they)'m\b/g, '$1 am')
    // An ordinal is its number: "173rd" is 173.
    .replace(/(\d)(?:st|nd|rd|th)\b/g, '$1')
    .replace(/[^\p{L}\p{N}'& ]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
  // Numbers said or written in pieces are one number, in two cases only. Two groups of figures side by side
  // ("1 73" is 173), as a transcriber splits one number. And a tens word with a unit word after it ("twenty
  // three", "seventy-third" are 23 and 73). Nothing else is joined: "20 3rd Street" is not 23rd Street, and
  // "the second one" is not 21.
  const joined: Array<{ text: string; from: 'figures' | 'tens' | 'unit' | 'word' }> = [];
  for (const word of words) {
    const spelled = ONE_SPELLING[word];
    const text = spelled ?? word;
    const from = /^\d+$/.test(word) ? 'figures' : spelled && /^[2-9]0$/.test(spelled) ? 'tens' : spelled && /^[1-9]$/.test(spelled) ? 'unit' : 'word';
    const last = joined[joined.length - 1];
    if (last && last.from === 'figures' && from === 'figures') last.text += text;
    else if (last && last.from === 'tens' && from === 'unit') joined[joined.length - 1] = { text: String(Number(last.text) + Number(text)), from: 'word' };
    else joined.push({ text, from });
  }
  return joined.map((piece) => piece.text);
}

/** The words of a line, as they are compared with another reading of it (`comparable`). */
function wordSet(text: string): Set<string> {
  return new Set(comparable(text));
}

/** The share of their words two readings of a turn must have in common to count as one reading. */
const SAME_WORDS_FLOOR = 0.6;

/**
 * Whether two transcripts of one caller turn read it the same way. They do
 * when one holds the other (a transcriber still catching up has the start of
 * the line), when both are a bare yes or a bare no, or when most of their
 * words are shared. "At 5532 Big River Drive?" and "5532 Big River Drive."
 * are one reading; "He's not signing." and "So it's not static." are two,
 * and neither is what the caller said.
 */
export function sameWords(a: string, b: string): boolean {
  const first = wordSet(a);
  const second = wordSet(b);
  if (first.size === 0 || second.size === 0) return true;
  if (isBackchannel(a) && isBackchannel(b)) return true;
  if (first.size <= 2 && second.size <= 2) {
    const answer = readYesNo(a);
    if (answer !== null && answer === readYesNo(b)) return true;
  }
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  if (shared === Math.min(first.size, second.size)) return true;
  return shared / (first.size + second.size - shared) >= SAME_WORDS_FLOOR;
}

/** Words that carry nothing a reply depends on: the sounds and courtesies around what was said. */
const NO_INFORMATION = new Set(
  (
    "um uh er erm hmm mm well so like okay ok oh ah please thanks thank you it's its it is a an the my our i i'm im we we're that's this that " +
    "there there's got have i've just really actually"
  ).split(' '),
);
/** Words that take back, or set against, what was said before them. */
const CORRECTION = /\b(?:actually|i mean|no,|not|sorry,|wait|rather|instead|scratch that)\b/i;

/** The words of a line that say something, in order, as plain lower-case tokens. */
function informationOf(text: string): string[] {
  return normalise(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' -]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word && !NO_INFORMATION.has(word));
}

/**
 * Whether a caller's finished line carries the information a reply was
 * prepared for (`basis`, what was heard of the line when the reply was
 * predicted).
 *
 *   same       nothing a reply depends on differs: the same words that say
 *              something, in the same order, the same yes or no, the same
 *              figures, and nothing in the finished line that takes any of it
 *              back. "Honda Civic" and "It's a Honda Civic."
 *   extension  the finished line is the basis and then more: "I need a tow"
 *              and "I need a tow because the car won't start". The more may
 *              be the answer to the very question the reply would ask.
 *   different  anything else, a correction above all: "Honda Civic" and
 *              "Actually, it's a Toyota Corolla"; "19th Avenue" and "19th
 *              Avenue, not 19th Street".
 *
 * Only `same` lets a predicted reply be said. The caller's last word on a
 * thing is the one that counts, and only the reply made from the whole of
 * what they said can be held to that.
 */
export function sameInformation(basis: string, finished: string): 'same' | 'extension' | 'different' {
  const before = informationOf(basis);
  const after = informationOf(finished);
  if (before.length === 0 || after.length === 0) return 'different';
  // A word that takes something back, where the basis had none: whatever else matches, it is not the same line.
  if (CORRECTION.test(finished) && !CORRECTION.test(basis)) return 'different';
  if (readYesNo(basis) !== readYesNo(finished) || numbersDiffer(basis, finished)) return 'different';
  if (basis.replace(/\D/g, '').length === 0 !== (finished.replace(/\D/g, '').length === 0)) return 'different';
  const starts = before.every((word, i) => after[i] === word);
  if (starts && after.length === before.length) return 'same';
  return starts ? 'extension' : 'different';
}

/** The most words a line may have gained and still be the answer a reply was made for. */
const EXTENSION_WORDS_MAX = 3;
/**
 * Words that open something new after an answer: a reason, a second thing, a
 * place, a time. What follows one may be the answer to the very question the
 * reply would go on to ask.
 */
const OPENS_MORE = new Set(
  'and but because cause cuz also plus then except though although if when while where at on in near by to from for with about until since before after or'.split(' '),
);

/**
 * Whether a finished line that says more than a reply was made for
 * (`sameInformation` gave `extension`) only finishes the same answer: a word
 * or two more of the thing they were naming, and nothing new begun. "It's a
 * Honda" and "It's a Honda Civic."; "I need a tow" and "I need a tow truck".
 * On a real call (073065aa) the reply made for "It's a Honda" was thrown
 * away for the "Civic" that followed, and the same reply was then made again
 * from scratch.
 *
 * Not when what was added opens something more ("I need a tow because it
 * won't start", "a Honda at the Shell on Fifth"), has a figure in it, or
 * runs past EXTENSION_WORDS_MAX words: any of those may answer the next
 * question, and only the reply made from the whole line can know.
 */
export function harmlessExtension(basis: string, finished: string): boolean {
  if (sameInformation(basis, finished) !== 'extension') return false;
  const added = informationOf(finished).slice(informationOf(basis).length);
  if (added.length === 0 || added.length > EXTENSION_WORDS_MAX) return false;
  return !added.some((word) => OPENS_MORE.has(word) || /\d/.test(word));
}

/**
 * Whether a reply made for `basis` still answers `finished`: the same
 * information, or the same answer finished off (`harmlessExtension`).
 *
 * `heard`: the reply is already being said (released early). It is then
 * stopped only for a difference a caller would notice, not for one of
 * wording between two transcribers ("A gray Honda Civic", "A Honda Civic"): the
 * two read as one line (`sameWords`), with the same figures and the same
 * yes or no, and nothing in the finished line that takes anything back.
 */
export function replyStillAnswers(basis: string, finished: string, heard = false): boolean {
  if (sameInformation(basis, finished) === 'same' || harmlessExtension(basis, finished)) return true;
  if (!heard) return false;
  if (CORRECTION.test(finished) && !CORRECTION.test(basis)) return false;
  if (readYesNo(basis) !== readYesNo(finished) || numbersDiffer(basis, finished)) return false;
  if (basis.replace(/\D/g, '').length === 0 !== (finished.replace(/\D/g, '').length === 0)) return false;
  const before = informationOf(basis);
  const after = informationOf(finished);
  // Read as one line, and no longer than the answer finished off would be.
  return sameWords(basis, finished) && after.length - before.length <= EXTENSION_WORDS_MAX && !after.slice(before.length).some((word) => OPENS_MORE.has(word));
}

/**
 * Whether two transcripts of one turn have different numbers in them: each
 * has figures, and the figures are not the same ones. "5532 Big River
 * Drive" and "5530 Big River Drive" are the same words but for one, which
 * `sameWords` lets pass, and two different places; a phone number one digit
 * out reaches nobody. Figures only against figures: "2" and "two" are not
 * compared, and a transcript with no figures at all says nothing here.
 */
export function numbersDiffer(a: string, b: string): boolean {
  // After the same normalising as the words: "Fifth Street" and "5th Street" hold the same figure.
  const first = comparable(a).join(' ').replace(/\D/g, '');
  const second = comparable(b).join(' ').replace(/\D/g, '');
  return first.length > 0 && second.length > 0 && first !== second;
}

/** Whether two transcripts of one turn say the same thing: the same words (`sameWords`), with the same figures in them. */
function agree(a: string, b: string): boolean {
  return sameWords(a, b) && !numbersDiffer(a, b);
}

/** A caller's turn as the reply is told of it: the words, the kind of line, and a second reading that disagrees. */
export interface TurnReading {
  text: string;
  kind: CallerWordsKind;
  /** What the other transcriber made of the same turn, when the two read it differently (`sameWords`). */
  other?: string;
  /**
   * The words are a running text of the live transcriber, which it may
   * still change: neither transcriber has settled the turn yet. Left out for
   * words that are settled.
   */
  interim?: true;
  /**
   * Both transcribers have settled the turn and read it differently: what
   * was said is not known from the transcripts. A detail saved on such a
   * turn is not taken for confirmed (`TurnHearing`). Left out otherwise:
   * a running text that differs from a settled one is not yet a dispute.
   */
  disputed?: true;
}

/**
 * Everything the transcribers made of one caller turn, each reading kept as
 * it came, and the one the call goes by. Nothing here says what the caller
 * said: two transcripts are two readings of audio neither of them is. The
 * realtime model heard that audio; the judge (Jev) reads text, the same text
 * as is here, and cannot settle between two readings of a sound it never
 * had.
 */
export interface TurnHearing {
  /** The session's own transcript: undefined while it has not come, null when it came with no words. */
  openai?: string | null;
  /** The live transcriber's words for the turn, or null for none. */
  live: string | null;
  /** Those words are settled, not a running text. */
  liveFinal: boolean;
  /** How sure the live transcriber said it was, 0 to 1, when it said. Its own scale: not to be set against anyone else's. */
  liveConfidence?: number;
  /** How its words were put to this turn: by where in the call's audio they lie, or by when they arrived. */
  placedBy?: 'audio' | 'arrival';
  /** The words the call goes by, and whose they are. */
  selected: string | null;
  source: 'openai' | 'live' | null;
  /** The selected words are settled. */
  final: boolean;
  /** Two settled readings that differ in substance (`sameWords`). */
  disputed: boolean;
}

/**
 * The reading the call goes by, from everything heard of a turn. The
 * session's transcript once it is here: it is of the whole turn, and settled.
 * Until then the live transcriber's words. A reading is never chosen for
 * being the surer of the two: one transcriber's confidence says nothing of
 * the other's, and a transcriber can be sure and wrong (on a real call,
 * 4dbce454, both were wrong on the same turn).
 */
export function hearingOf(heard: {
  openai?: string | null;
  live: string | null;
  liveFinal: boolean;
  liveConfidence?: number;
  placedBy?: 'audio' | 'arrival';
  /**
   * Whose words the call keeps for its caller lines (AI_REALTIME_TRANSCRIPT).
   * `live`: the live transcriber's settled words where it has any, and the
   * session's where it has none. The other reading is kept beside it either
   * way, and the two are compared the same.
   */
  kept?: 'openai' | 'live';
}): TurnHearing {
  const openai = heard.openai?.trim() || (heard.openai === undefined ? undefined : null);
  const live = heard.live?.trim() || null;
  const liveFirst = heard.kept === 'live' && live !== null && heard.liveFinal;
  const selected = liveFirst ? live : (openai ?? live);
  const source = liveFirst ? 'live' : openai ? 'openai' : live ? 'live' : null;
  return {
    ...(openai !== undefined ? { openai } : {}),
    live,
    liveFinal: heard.liveFinal,
    ...(heard.liveConfidence !== undefined ? { liveConfidence: heard.liveConfidence } : {}),
    ...(heard.placedBy ? { placedBy: heard.placedBy } : {}),
    selected: selected ?? null,
    source,
    final: source === 'openai' || (source === 'live' && heard.liveFinal),
    disputed: Boolean(openai && live && heard.liveFinal && !agree(openai, live)),
  };
}

/** The words and numbers of a text, as they are compared between a saved value and a transcript (`comparable`: "Saint" is borne out by "St"). */
function tokensOf(text: string): string[] {
  return comparable(text.replace(/['’]/g, '')).filter((token) => token.length > 1 || /\d/.test(token));
}

/** Whether a transcript has everything a saved value says: each of its words, or, for a number, its digits in a row. */
export function borneOutBy(value: string, reading: string): boolean {
  const digits = value.replace(/\D/g, '');
  // A phone number, however each side wrote it down: its last ten digits, so a country code one side left out is no difference.
  if (digits.length >= 7 && digits.length >= value.replace(/\s/g, '').length - 4) return reading.replace(/\D/g, '').includes(digits.slice(-10));
  const said = new Set(tokensOf(reading));
  // "jump_start", "5532 Big River Drive", "Ford".
  return tokensOf(value.replace(/_/g, ' ')).every((token) => said.has(token));
}

/**
 * Which of the details saved on a turn the two transcripts of it do not
 * both bear out, where they are in dispute (`TurnHearing.disputed`); none
 * where they are not. Asked only of `keys`, the details a wrong value of
 * which sends a truck to the wrong place or the wrong person.
 *
 * A detail both transcripts have is not in dispute, though the turn is:
 * "I'm Jacob, it's a Ford" and "I'm Jacob, it's afford" agree on the name.
 * A yes or a no (whether the vehicle moves) is borne out when both read the
 * same answer. This says nothing of which transcript is right, and does not
 * use how sure either transcriber was: it only finds what cannot be taken
 * as heard, so that it is checked with the caller and not written down as
 * said.
 */
export function fieldsInDispute(slots: Readonly<Record<string, unknown>>, hearing: Pick<TurnHearing, 'openai' | 'live' | 'disputed'>, keys: readonly string[]): string[] {
  const { openai, live } = hearing;
  if (!hearing.disputed || !openai || !live) return [];
  return keys.filter((key) => {
    const value = slots[key];
    if (typeof value === 'boolean') {
      const answer = readYesNo(openai);
      return answer === null || answer !== readYesNo(live);
    }
    if (typeof value !== 'string' || !value.trim()) return false;
    return !(borneOutBy(value, openai) && borneOutBy(value, live));
  });
}

/**
 * Whether the two transcripts of a turn in dispute disagree on the answer
 * itself: one has a yes, or a no, that the other does not have.
 */
export function answerInDispute(hearing: Pick<TurnHearing, 'openai' | 'live' | 'disputed'>): boolean {
  if (!hearing.disputed || !hearing.openai || !hearing.live) return false;
  // One has a yes and the other a no. A yes one of them missed ("Yeah." written "here") is a yes: on a real
  // call (7a0baa79) that was asked about four times.
  const first = readYesNo(hearing.openai);
  const second = readYesNo(hearing.live);
  return first !== null && second !== null && (first === 'no') !== (second === 'no');
}

/**
 * Of two readings of one caller turn that differ, the likelier one, given
 * the question the caller was answering: the first when nothing tells them
 * apart. Nothing here knows what was said. It is a choice of which text to
 * go on with, so that the call goes on: what is saved from it is marked as
 * not clearly heard and said to the caller in the read-back.
 *
 *   - text in English letters, over text that is not;
 *   - a whole answer to the question asked (`completeAnswer`), over a line that is not one;
 *   - a line that names something the towing team needs (a road, a vehicle, a number), over one that names nothing;
 *   - the longer, where one holds the other.
 */
export function likelierReading(action: string | undefined, first: string, second: string): string {
  const score = (text: string): number => {
    let points = 0;
    if (!hasOtherScript(text)) points += 8;
    if (action && completeAnswer(action, text)) points += 4;
    if (carriesDetail(text) || readYesNo(text) !== null) points += 2;
    if (TERMINAL.test(text.trim()) && classifyCallerWords(text) !== 'unfinished') points += 1;
    return points;
  };
  const a = score(first);
  const b = score(second);
  if (a !== b) return a > b ? first : second;
  const one = wordSet(first);
  const other = wordSet(second);
  // The same words and more: the fuller reading.
  if (other.size > one.size && [...one].every((word) => other.has(word))) return second;
  return first;
}

/**
 * What kind of line a caller's turn is, from one transcript or from two.
 *
 * Two transcribers listen to a call, and on a phone line they often
 * disagree. On a real call (4dbce454) the caller said "It's not starting"
 * three times and "A tow" once; one transcript had "He's not signing.",
 * "I don't know, it's frustrating." and "Artó?", the other "So it's not
 * static.", "I don't know. It's not starting." and "At Coke.". The first
 * was taken as what they said every time: "Artó?" was a question, answered
 * without tools ("I can't check that from here"), and the receptionist asked
 * what they needed for 50 seconds. The model had heard "a tow" itself.
 *
 * Where the two disagree, neither is a fact. A detail in either is a detail:
 * the model saves what it heard. Otherwise the line is of no known kind,
 * whatever one transcript makes of it, unless both make the same of it (a
 * question in other words is still a question). Such a line keeps its
 * tools, and the reply is told the transcripts disagree.
 */
export function readTurn(text: string, other?: string): TurnReading {
  const kind = classifyCallerWords(text);
  if (!other || agree(text, other)) return { text, kind };
  const second = classifyCallerWords(other);
  if (kind === 'detail' || second === 'detail') return { text, kind: 'detail', other };
  if (kind === second && kind !== 'unknown') return { text, kind };
  // Either reading a complaint or a question: it is replied to, as one, with both readings beside it. On a real
  // call (f2024525 turn 9) "Don't need to be so rushy rushy." against "It was too confrontational, like, calm
  // down a bit." was of no known kind, and met with "Where are you right now?".
  for (const wants of ['complaint', 'question'] as const) if (kind === wants || second === wants) return { text: kind === wants ? text : other, kind: wants, other: kind === wants ? other : text };
  return { text, kind: 'unknown', other };
}

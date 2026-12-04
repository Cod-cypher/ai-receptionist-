/**
 * Whether the caller's own words ask to end the call or to be called back, on the cascade path.
 *
 * The models may call `end_call` and `request_callback`, and a model reads a call's end into lines that are not
 * one. Rehearsal f2 (LONG RUN item 24): to "My rental Kia Sorento has a flat tire and the spare is flat too. It's at
 * 300 Reunion Boulevard in Dallas in the hotel car park. And I need a tow." the details model called `end_call`
 * ("job details collected"), with no name and no number confirmed, and the caller heard "Someone from the towing
 * team will call you back shortly. Goodbye." after their first sentence. Either call is done only when these
 * words are in the line; else it is journalled and set aside, and the clerk goes on.
 */

/** "Bye", "never mind", "forget it", "I have to go", "I'm all set", "I don't need it any more", "cancel". */
const ENDING =
  /\b(?:bye|goodbye|good ?night|never ?mind|forget (?:it|about it)|(?:i'?ve |i )?(?:gotta|got to|have to|need to|must) (?:go|run|hang up)|hang(?:ing)? up|cancel(?: it| that| the (?:tow|call|request))?|(?:don'?t|do not|no longer) need (?:it|you|the tow|a tow|help|anything|the service)(?: any ?more| now)?|(?:someone|somebody|a friend|my \w+) (?:is |'s )?(?:already )?(?:here|coming|on (?:the|their|his|her) way|got it (?:going|started))|i'?ll (?:call|ring) (?:you |someone )?(?:back|later|another)|stop (?:calling|asking))\b/i;

/** "Call me back", "can I speak to a person", "a manager", "a real human". */
const CALLBACK =
  /\b(?:call me (?:back|later|in a (?:bit|while|minute))|ring me (?:back|later)|(?:call|ring) back (?:later|in)|(?:speak|talk) (?:to|with) (?:a |an |the |some(?:one|body) |your )?(?:person|human|real person|someone|somebody|manager|supervisor|operator|dispatcher|driver|owner|boss|representative|agent)|(?:a |an )?(?:real|actual|live) (?:person|human)|(?:get|put) me (?:through )?to (?:a |the )?(?:person|human|manager|supervisor|dispatcher|someone)|have (?:someone|somebody|them|the team|a person) call me)\b/i;

/** Said as the whole of a line only: "I'm all set.", "That's all I needed." ("I'm good" opens many a line that goes on.) */
const ENDING_LINE = /^(?:(?:okay|ok|alright|well|no),?\s+)?(?:i'?m (?:all )?(?:done|set|good)(?: now| here)?|(?:that'?s|that is|that'll be) all(?: i need(?:ed)?)?)(?:,? thanks| thank you)?[.!]?$/i;

/** The caller's words ask to finish the call. */
export function asksToEnd(words: string): boolean {
  const said = words.replace(/[’‘]/g, "'").trim();
  return ENDING.test(said) || ENDING_LINE.test(said);
}

/** The caller's words ask for a person, or to be called back. */
export function asksForCallback(words: string): boolean {
  return CALLBACK.test(words.replace(/[’‘]/g, "'"));
}

/**
 * A line that is one thing said over ("Something else. Something else.", "No, no."), as that thing said once; any
 * other line as it is. Rehearsal j2, round 3: "Something else. Something else." was not read as "something else", went
 * to the model as a remark, and the service was asked again.
 */
export function saidOnce(words: string): string {
  const pieces = words.trim().split(/[.,!?;]+\s*/).map((piece) => piece.trim()).filter(Boolean);
  if (pieces.length < 2) return words;
  const first = pieces[0]!.toLowerCase();
  if (!pieces.every((piece) => piece.toLowerCase() === first)) return words;
  const end = /[?!]\s*$/.exec(words.trim())?.[0].trim() ?? '.';
  return `${pieces[0]}${end}`;
}

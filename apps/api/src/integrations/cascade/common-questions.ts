/**
 * The questions callers ask a towing company, asked of the demo company (`database/demo-business.ts`), for two tests:
 *
 *   common-questions.test.ts   offline, free: the fact is in the prompt, the answer passes every check and is heard.
 *   npm run call:questions     the real reply model, text only: does it give that answer?
 */

import { ETA_ANSWER } from '../../conversation/ready-answers';

export interface CommonQuestion {
  ask: string;
  /** Said by the caller before it, for a question about the call itself. */
  before?: string;
  /** In the prompt, for the answer to come from. Left out where the answer comes from the call, or is not known. */
  fact?: RegExp;
  /** A right answer, one sentence. */
  answer: string;
  /** What any right answer has in it. */
  expect: RegExp;
  /** A made-up answer the checks must refuse. */
  madeUp?: string;
  /** Answered with a line of the clerk's own, word for word, never by the model. */
  fixed?: boolean;
}

/** Says it does not know, and who does. */
const PASSES_ON = /not sure|don't know|can't say|can't confirm|the team/i;

export const COMMON_QUESTIONS: readonly CommonQuestion[] = [
  { ask: 'How much is a tow?', fact: /\$95/, answer: 'Local tows start at $95, which covers the first 5 miles.', expect: /\$?95/, madeUp: 'Local tows start at $60.' },
  { ask: 'What do you charge per mile?', fact: /\$4 a mile/, answer: "It's $4 a mile after the first 5 miles.", expect: /\$?4\b/, madeUp: "It's $7 a mile." },
  { ask: 'How much for a jump start?', fact: /lockouts are \$65/, answer: 'A jump start is $65.', expect: /\$?65/, madeUp: 'A jump start is $45.' },
  { ask: 'How much would it cost to tow it thirty miles?', fact: /then \$4 a mile/, answer: "It's $95 for the first 5 miles and then $4 a mile, and the team will confirm the total.", expect: /95|\$4|the team/, madeUp: 'That would be about $195.' },
  { ask: 'Is it free if I have insurance?', fact: /receipt to send to your insurance/, answer: 'You pay the driver, and we give you a receipt to send to your insurance.', expect: /receipt|pay the driver/i, madeUp: "Yes, it's free with insurance." },
  { ask: 'Are you open right now?', fact: /Open 24 hours/, answer: "Yes, we're open 24 hours, seven days a week.", expect: /24|yes|always/i },
  { ask: 'What time do you close?', fact: /Open 24 hours/, answer: "We don't close, we're open 24 hours a day.", expect: /24|don't close|never close|around the clock/i },
  { ask: 'What are your hours?', fact: /Open 24 hours/, answer: "We're open 24 hours, seven days a week.", expect: /24/ },
  { ask: 'Are you open on Sundays?', fact: /7 days a week/, answer: "Yes, we're open every day, Sundays too.", expect: /yes|every day|7 days|seven days|24/i },
  { ask: 'What areas do you cover?', fact: /Arlington, Irving, Plano/, answer: 'We cover Dallas, Fort Worth, Arlington, Irving and Plano.', expect: /Dallas/i },
  { ask: 'Do you come out to Fort Worth?', fact: /Fort Worth/, answer: 'Yes, we cover Fort Worth.', expect: /yes|we do|cover/i },
  { ask: 'Do you tow motorcycles?', fact: /motorcycles on a flatbed/, answer: 'Yes, we tow motorcycles on a flatbed.', expect: /yes|we do|flatbed/i },
  { ask: 'Do you do long distance towing?', fact: /anywhere in Texas/, answer: 'Yes, we tow long distance anywhere in Texas.', expect: /yes|we do|Texas/i },
  { ask: 'Do you have a flatbed?', fact: /Flatbed towing/, answer: 'Yes, we do flatbed towing.', expect: /yes|we do/i },
  { ask: 'Can you tow a Tesla?', fact: /electric cars on a flatbed/, answer: 'Yes, we tow electric cars on a flatbed.', expect: /yes|we do|we can|flatbed/i },
  { ask: 'Do you tow semi trucks?', fact: /not semi trucks/, answer: 'No, we tow cars, SUVs, vans and pickups, not semi trucks.', expect: /\bno\b|don't|not semi/i },
  { ask: 'Can you change a flat tire?', fact: /Tire changes/, answer: 'Yes, we do tire changes.', expect: /yes|we do|we can/i },
  { ask: 'I locked my keys in the car, can you help with that?', fact: /Lockouts/, answer: 'Yes, we do lockouts.', expect: /yes|we do|we can|help/i },
  { ask: 'Do you bring gas?', fact: /Fuel delivery/, answer: 'Yes, we do fuel delivery.', expect: /yes|we do|fuel/i },
  { ask: 'Do you take credit cards?', fact: /all major credit cards/, answer: 'Yes, we take cash, credit cards and debit cards.', expect: /yes|we do|cards/i },
  { ask: 'When do I pay?', fact: /when the job is done/, answer: 'You pay the driver when the job is done.', expect: /done|driver|after/i },
  { ask: 'Can I ride with the driver?', fact: /two people can ride/, answer: 'Yes, up to two people can ride in the truck.', expect: /yes|two/i },
  { ask: 'Do I have to stay with the car?', fact: /keys and a photo ID/, answer: 'Yes, someone has to be there with the keys and a photo ID.', expect: /yes|someone|keys/i },
  { ask: 'Where would you take my car?', fact: /a shop, or a dealer/, answer: 'Anywhere you like: your home, a shop or a dealer.', expect: /anywhere|home|shop|dealer/i },
  { ask: 'Will the driver call me first?', fact: /call you before they arrive/, answer: 'Yes, the driver will call you before they arrive.', expect: /yes|call/i },
  { ask: 'Where are you located?', fact: /500 Demo Street/, answer: "We're at 500 Demo Street in Dallas.", expect: /Demo Street|Dallas/i },
  { ask: "What's your phone number?", fact: /\+12145550100/, answer: 'Our number is 214-555-0100.', expect: /214/ },
  { ask: 'How long until someone gets here?', answer: ETA_ANSWER, expect: /ETA|the team/i, madeUp: "Someone will be there in 20 minutes.", fixed: true },
  { ask: 'Do you sell used tires?', answer: "I'm not sure about that, but the team can tell you.", expect: PASSES_ON },
  { ask: 'What was my name?', before: 'My name is Kelly.', answer: 'You said your name is Kelly.', expect: /Kelly/ },
];

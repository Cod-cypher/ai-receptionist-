/**
 * The demo towing company: what `npm run seed` writes, and what the common-questions test asks about.
 *
 * INVENTED DATA. The prices, the address and the 555 numbers are made up for test calls. A real company's own details
 * go in through the dashboard's Settings page.
 */

import { formatBusinessHours, type BusinessFacts, type BusinessHours } from '@towai/shared';

export const DEMO_HOURS: BusinessHours[] = Array.from({ length: 7 }, (_, day) => ({ day, open: '00:00', close: '23:59', closed: false }));

export const DEMO_SERVICES = [
  'Local towing',
  'Long-distance towing',
  'Flatbed towing',
  'Motorcycle towing',
  'Roadside assistance',
  'Jump starts',
  'Tire changes',
  'Fuel delivery',
  'Lockouts',
];

export const DEMO = {
  name: 'Liberty Towing',
  phone: '+12145550100',
  address: '500 Demo Street, Dallas, Texas',
  timezone: 'America/Chicago',
  regionPrefix: '+1',
  areas: ['Dallas', 'Fort Worth', 'Arlington', 'Irving', 'Plano'],
  greeting: 'Thanks for calling Liberty Towing. How can I help?',
  pricingInfo: 'Local tows start at $95, which covers the first 5 miles, then $4 a mile. Jump starts, tire changes, fuel delivery and lockouts are $65. Long distance is quoted by the team.',
  emergencyContact: '+12145550101',
  faq: [
    { question: 'Do you tow motorcycles?', answer: 'Yes, we tow motorcycles on a flatbed.' },
    { question: 'Do you do long distance towing?', answer: 'Yes, we tow long distance anywhere in Texas.' },
    { question: 'How can I pay?', answer: 'We take cash, all major credit cards and debit cards. You pay the driver when the job is done.' },
    { question: 'Do you take insurance?', answer: 'You pay the driver, and we give you a receipt to send to your insurance or motor club.' },
    { question: 'Can I ride with the driver?', answer: 'Yes, up to two people can ride in the truck.' },
    { question: 'Do I have to be with the car?', answer: 'Yes, someone has to be there with the keys and a photo ID.' },
    { question: 'Can you tow an all-wheel drive or electric car?', answer: 'Yes, we tow all-wheel drive and electric cars on a flatbed.' },
    { question: 'Do you tow big trucks or RVs?', answer: 'No, we tow cars, SUVs, vans and pickups, not semi trucks or RVs.' },
    { question: 'Where do you take the car?', answer: 'Anywhere you like: your home, a shop, or a dealer.' },
    { question: 'Will the driver call me?', answer: 'Yes, the driver will call you before they arrive.' },
  ],
} as const;

/** The demo company as a call is given it. */
export const DEMO_FACTS: BusinessFacts = {
  name: DEMO.name,
  phone: DEMO.phone,
  website: null,
  address: DEMO.address,
  serviceAreas: [...DEMO.areas],
  services: [...DEMO_SERVICES],
  businessHoursText: formatBusinessHours(DEMO_HOURS),
  isOpenNow: true,
  pricingInfo: DEMO.pricingInfo,
  emergencyContact: DEMO.emergencyContact,
  faq: DEMO.faq.map((entry) => ({ ...entry })),
  tone: 'friendly',
  businessInstructions: null,
};

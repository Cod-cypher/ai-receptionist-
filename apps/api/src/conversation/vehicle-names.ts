/**
 * Makes and models a caller in the US or Canada is likely to name, and what
 * each model is a model of.
 *
 * Two uses. A model said without its make is given one: "a Corolla" is a
 * Toyota Corolla. And a make or model that is on no list is not taken for
 * one: on a real call (d16a64b4) a transcriber wrote "Pizza Corolla", it was
 * saved as the make and model, and it was read back to the caller and sent
 * to the towing team. A word that names no vehicle is refused, and the
 * question is asked once more in other words (next-action.ts).
 *
 * The list errs towards long: a real vehicle refused costs the caller one
 * more question and the towing team a blank. Heavy trucks and motorcycles
 * are here by make; their models are mostly numbers, which are accepted
 * after a known make.
 */

/** Each make as it is saved, with the models known for it. */
const MODELS_BY_MAKE: Readonly<Record<string, readonly string[]>> = {
  Acura: ['ILX', 'Integra', 'MDX', 'RDX', 'RL', 'RLX', 'RSX', 'TL', 'TLX', 'TSX', 'ZDX', 'NSX'],
  'Alfa Romeo': ['Giulia', 'Stelvio', 'Tonale'],
  Audi: ['A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'Q3', 'Q4', 'Q5', 'Q7', 'Q8', 'S3', 'S4', 'S5', 'TT', 'e-tron', 'R8'],
  Bentley: ['Bentayga', 'Continental', 'Flying Spur'],
  BMW: ['2 Series', '3 Series', '4 Series', '5 Series', '7 Series', 'X1', 'X2', 'X3', 'X4', 'X5', 'X6', 'X7', 'Z4', 'i3', 'i4', 'iX', 'M3', 'M5', '328i', '330i', '335i', '528i', '530i', '535i'],
  Buick: ['Enclave', 'Encore', 'Envision', 'LaCrosse', 'LeSabre', 'Lucerne', 'Regal', 'Rendezvous', 'Verano', 'Century'],
  Cadillac: ['ATS', 'CT4', 'CT5', 'CT6', 'CTS', 'DeVille', 'DTS', 'Escalade', 'SRX', 'STS', 'XT4', 'XT5', 'XT6', 'XTS', 'Lyriq'],
  Chevrolet: [
    ...['Avalanche', 'Aveo', 'Blazer', 'Bolt', 'Camaro', 'Captiva', 'Cavalier', 'Cobalt', 'Colorado', 'Corvette', 'Cruze', 'Equinox', 'Express', 'HHR'],
    ...['Impala', 'Malibu', 'Monte Carlo', 'S-10', 'Silverado', 'Sonic', 'Spark', 'Suburban', 'Tahoe', 'Tracker', 'TrailBlazer', 'Traverse', 'Trax', 'Volt'],
  ],
  Chrysler: ['200', '300', 'Aspen', 'Pacifica', 'PT Cruiser', 'Sebring', 'Town and Country', 'Voyager'],
  Dodge: ['Avenger', 'Caliber', 'Caravan', 'Challenger', 'Charger', 'Dakota', 'Dart', 'Durango', 'Grand Caravan', 'Hornet', 'Journey', 'Neon', 'Nitro', 'Viper'],
  Ferrari: [],
  Fiat: ['500', '500X', '500L'],
  Ford: [
    ...['Bronco', 'C-Max', 'Crown Victoria', 'E-150', 'E-250', 'E-350', 'EcoSport', 'Edge', 'Escape', 'Excursion', 'Expedition', 'Explorer'],
    ...['F-150', 'F-250', 'F-350', 'F-450', 'F-550', 'Fiesta', 'Five Hundred', 'Flex', 'Focus', 'Freestyle', 'Fusion', 'Maverick', 'Mustang'],
    ...['Ranger', 'Taurus', 'Thunderbird', 'Transit', 'Transit Connect', 'Lightning', 'Mach-E', 'Econoline'],
  ],
  Freightliner: ['Cascadia', 'Columbia', 'M2', 'Sprinter'],
  Genesis: ['G70', 'G80', 'G90', 'GV70', 'GV80'],
  GMC: ['Acadia', 'Canyon', 'Envoy', 'Jimmy', 'Savana', 'Sierra', 'Sonoma', 'Terrain', 'Yukon', 'Denali'],
  'Harley-Davidson': ['Sportster', 'Softail', 'Road King', 'Street Glide', 'Road Glide', 'Fat Boy'],
  Hino: [],
  Honda: ['Accord', 'Civic', 'Clarity', 'CR-V', 'CR-Z', 'Crosstour', 'Element', 'Fit', 'HR-V', 'Insight', 'Odyssey', 'Passport', 'Pilot', 'Prelude', 'Ridgeline', 'S2000'],
  Hummer: ['H1', 'H2', 'H3'],
  Hyundai: ['Accent', 'Azera', 'Elantra', 'Genesis', 'Ioniq', 'Kona', 'Palisade', 'Santa Cruz', 'Santa Fe', 'Sonata', 'Tiburon', 'Tucson', 'Veloster', 'Venue', 'Veracruz'],
  Infiniti: ['EX35', 'FX35', 'G35', 'G37', 'M35', 'Q50', 'Q60', 'Q70', 'QX50', 'QX56', 'QX60', 'QX80'],
  International: ['4300', 'Durastar', 'LT', 'ProStar'],
  Isuzu: ['NPR', 'NQR', 'Rodeo', 'Trooper', 'D-Max'],
  Jaguar: ['E-Pace', 'F-Pace', 'F-Type', 'XE', 'XF', 'XJ', 'XK', 'S-Type', 'X-Type'],
  Jeep: ['Cherokee', 'Commander', 'Compass', 'Gladiator', 'Grand Cherokee', 'Liberty', 'Patriot', 'Renegade', 'Wagoneer', 'Grand Wagoneer', 'Wrangler'],
  Kawasaki: ['Ninja', 'Vulcan'],
  Kenworth: ['T680', 'T880', 'W900'],
  Kia: ['Cadenza', 'Carnival', 'EV6', 'Forte', 'K5', 'Niro', 'Optima', 'Rio', 'Sedona', 'Seltos', 'Sorento', 'Soul', 'Spectra', 'Sportage', 'Stinger', 'Telluride'],
  Lamborghini: [],
  'Land Rover': ['Defender', 'Discovery', 'Evoque', 'Freelander', 'LR2', 'LR3', 'LR4', 'Range Rover', 'Velar'],
  Lexus: ['CT', 'ES', 'ES 350', 'GS', 'GX', 'IS', 'IS 250', 'LS', 'LX', 'NX', 'RC', 'RX', 'RX 350', 'UX'],
  Lincoln: ['Aviator', 'Continental', 'Corsair', 'MKC', 'MKS', 'MKT', 'MKX', 'MKZ', 'Nautilus', 'Navigator', 'Town Car'],
  Mack: ['Anthem', 'Granite', 'Pinnacle'],
  Maserati: ['Ghibli', 'Levante', 'Quattroporte'],
  Mazda: ['CX-3', 'CX-30', 'CX-5', 'CX-50', 'CX-7', 'CX-9', 'CX-90', 'Mazda3', 'Mazda5', 'Mazda6', 'Miata', 'MX-5', 'RX-8', 'Tribute', 'Protege'],
  'Mercedes-Benz': ['A-Class', 'C-Class', 'E-Class', 'S-Class', 'CLA', 'CLS', 'GLA', 'GLB', 'GLC', 'GLE', 'GLK', 'GLS', 'G-Class', 'G-Wagon', 'ML350', 'Sprinter', 'Metris', 'C300', 'E350'],
  Mercury: ['Grand Marquis', 'Mariner', 'Milan', 'Mountaineer', 'Sable'],
  Mini: ['Cooper', 'Countryman', 'Clubman'],
  Mitsubishi: ['Eclipse', 'Eclipse Cross', 'Endeavor', 'Galant', 'Lancer', 'Mirage', 'Montero', 'Outlander'],
  Nissan: [
    ...['350Z', '370Z', 'Altima', 'Armada', 'Cube', 'Frontier', 'GT-R', 'Juke', 'Kicks', 'Leaf', 'Maxima', 'Murano', 'NV200', 'Pathfinder'],
    ...['Quest', 'Rogue', 'Sentra', 'Skyline', 'Titan', 'Versa', 'Xterra'],
  ],
  Oldsmobile: ['Alero', 'Cutlass', 'Cutlass Supreme', 'Intrigue'],
  Peterbilt: ['379', '389', '579'],
  Polestar: ['Polestar 2', 'Polestar 3'],
  Pontiac: ['Aztek', 'Bonneville', 'G5', 'G6', 'G8', 'Grand Am', 'Grand Prix', 'Sunfire', 'Torrent', 'Vibe', 'Firebird'],
  Porsche: ['911', 'Boxster', 'Cayenne', 'Cayman', 'Macan', 'Panamera', 'Taycan'],
  Ram: ['1500', '2500', '3500', 'ProMaster', 'Dakota'],
  Rivian: ['R1S', 'R1T'],
  'Rolls-Royce': [],
  Saab: ['9-3', '9-5'],
  Saturn: ['Aura', 'Ion', 'Outlook', 'Vue', 'Sky'],
  Scion: ['FR-S', 'iA', 'iM', 'tC', 'xA', 'xB', 'xD'],
  Subaru: ['Ascent', 'BRZ', 'Crosstrek', 'Forester', 'Impreza', 'Legacy', 'Outback', 'Tribeca', 'WRX', 'Baja'],
  Suzuki: ['Grand Vitara', 'SX4', 'Swift', 'XL7', 'Alto', 'Cultus', 'Mehran', 'Wagon R'],
  Tesla: ['Model 3', 'Model S', 'Model X', 'Model Y', 'Cybertruck'],
  Toyota: [
    ...['4Runner', '86', 'Avalon', 'bZ4X', 'C-HR', 'Camry', 'Celica', 'Corolla', 'Corolla Cross', 'Corona', 'Crown', 'Echo', 'FJ Cruiser', 'Highlander'],
    ...['Tercel', 'Hilux', 'Land Cruiser', 'Matrix', 'Prado', 'Prius', 'RAV4', 'Sequoia', 'Sienna', 'Solara', 'Supra', 'Tacoma', 'Tundra', 'Venza', 'Vitz', 'Yaris'],
  ],
  Volkswagen: ['Atlas', 'Beetle', 'CC', 'Eos', 'Golf', 'GTI', 'ID.4', 'Jetta', 'Passat', 'Rabbit', 'Taos', 'Tiguan', 'Touareg', 'Routan'],
  Volvo: ['C30', 'S40', 'S60', 'S80', 'S90', 'V60', 'V90', 'XC40', 'XC60', 'XC70', 'XC90', 'VNL'],
  Yamaha: ['R1', 'R6', 'V Star'],
  Ducati: [],
  Plymouth: ['Voyager', 'Neon', 'Breeze', 'Prowler'],
  Geo: ['Metro', 'Prizm', 'Tracker'],
  Datsun: [],
  Daihatsu: [],
  Peugeot: [],
  Renault: [],
  BYD: [],
};

/** Other ways a make is said or written, by the make it is. */
const MAKE_SAID_AS: Readonly<Record<string, string>> = {
  chevy: 'Chevrolet',
  chev: 'Chevrolet',
  vw: 'Volkswagen',
  volkswagon: 'Volkswagen',
  mercedes: 'Mercedes-Benz',
  benz: 'Mercedes-Benz',
  'mercedes benz': 'Mercedes-Benz',
  beemer: 'BMW',
  bimmer: 'BMW',
  harley: 'Harley-Davidson',
  'harley davidson': 'Harley-Davidson',
  'range rover': 'Land Rover',
  landrover: 'Land Rover',
  'rolls royce': 'Rolls-Royce',
  caddy: 'Cadillac',
  'mini cooper': 'Mini',
  navistar: 'International',
  hyundia: 'Hyundai',
  infinity: 'Infiniti',
  mazada: 'Mazda',
  alfa: 'Alfa Romeo',
};

/** Other ways a model is said or written, by the model it is. */
const MODEL_SAID_AS: Readonly<Record<string, string>> = {
  crv: 'CR-V',
  hrv: 'HR-V',
  rav: 'RAV4',
  'rav 4': 'RAV4',
  f150: 'F-150',
  'f 150': 'F-150',
  f250: 'F-250',
  'f 250': 'F-250',
  f350: 'F-350',
  'f 350': 'F-350',
  cx5: 'CX-5',
  'cx 5': 'CX-5',
  cx9: 'CX-9',
  'cx 9': 'CX-9',
  's 10': 'S-10',
  s10: 'S-10',
  'town & country': 'Town and Country',
  'four runner': '4Runner',
  'forerunner': '4Runner',
  '4 runner': '4Runner',
  'grand cherokee': 'Grand Cherokee',
  'model three': 'Model 3',
  'model why': 'Model Y',
  'trail blazer': 'TrailBlazer',
  vette: 'Corvette',
  'mach e': 'Mach-E',
  'pt cruiser': 'PT Cruiser',
  'g wagon': 'G-Wagon',
  'c class': 'C-Class',
  'e class': 'E-Class',
  's class': 'S-Class',
  'wagon r': 'Wagon R',
  sorrento: 'Sorento',
};

/** Lower case, no punctuation, single spaces: how a name is looked up. */
const key = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9&]+/g, ' ')
    .trim();

const MAKE_BY_KEY = new Map<string, string>();
/** Each model's key to its saved form and its make. A name two makes share ("Dakota", "Sprinter") keeps the first listed. */
const MODEL_BY_KEY = new Map<string, { make: string; model: string }>();

for (const [make, models] of Object.entries(MODELS_BY_MAKE)) {
  MAKE_BY_KEY.set(key(make), make);
  for (const model of models) {
    const k = key(model);
    if (!MODEL_BY_KEY.has(k)) MODEL_BY_KEY.set(k, { make, model });
    // "CR-V" is also said and written "CRV".
    const joined = k.replace(/ /g, '');
    if (joined !== k && !MODEL_BY_KEY.has(joined)) MODEL_BY_KEY.set(joined, { make, model });
  }
}
for (const [said, make] of Object.entries(MAKE_SAID_AS)) MAKE_BY_KEY.set(key(said), make);
for (const [said, model] of Object.entries(MODEL_SAID_AS)) {
  const known = MODEL_BY_KEY.get(key(model));
  if (known) MODEL_BY_KEY.set(key(said), known);
}

/** The make `text` names, as it is saved, or null. */
export function knownMake(text: string | undefined): string | null {
  return text ? (MAKE_BY_KEY.get(key(text)) ?? null) : null;
}

/** The model `text` names, with its make, or null. */
export function knownModel(text: string | undefined): { make: string; model: string } | null {
  return text ? (MODEL_BY_KEY.get(key(text)) ?? null) : null;
}

/** A model that is mostly a number ("579", "T680", "2500"): taken as said after a known make, where no list could hold them all. */
const NUMBERED_MODEL = /^(?=.*\d)[a-z0-9][a-z0-9 -]{0,11}$/i;

export type VehicleReading =
  /** A make, a model or both that are known, as they are saved. `makeGiven` is false where the make was not said, or what was said for it was not one. */
  | { known: true; make: string; model?: string; makeGiven: boolean }
  /** Nothing in what was sent names a vehicle. */
  | { known: false; said: string };

/**
 * What a make and a model, as the model sent them, name. Either may be
 * missing, and either may hold both ("Toyota Corolla" as the model).
 *
 *   "Toyota", "Corolla"    Toyota Corolla
 *   -, "Corolla"           Toyota Corolla, the make filled in
 *   "Pizza", "Corolla"     Toyota Corolla: the model is known, the make is not one
 *   "Peterbilt", "579"     Peterbilt 579: a number after a known make
 *   "Honda", "Zebra"       Honda: the make is known, the model is not one
 *   "Pizza", "Zebra"       nothing known
 */
export function readVehicle(make: string | undefined, model: string | undefined, options: { spoken?: boolean } = {}): VehicleReading {
  const saidMake = make?.trim() || undefined;
  // On the cascade path a model may come as it was spoken ("c x five", "rav four"): read in its written form.
  const saidModel = (options.spoken && model ? writtenModel(model) : model)?.trim() || undefined;
  const said = [saidMake, saidModel].filter(Boolean).join(' ');

  const directMake = knownMake(saidMake);
  const directModel = knownModel(saidModel) ?? (options.spoken && saidModel ? knownModel(saidModel.replace(/\s+/g, '')) : null);
  if (directModel) {
    // The make as said, where it is one and the model is a name it shares ("Dodge Dakota", "Ram Dakota").
    // A make that was said, and is one, stands: "Plymouth Voyager" is not turned into a Chrysler, and a caller
    // who puts the make right ("no, it's a Ford") is not overruled by the model saved before. Only a make that
    // is none, or was not said, is taken from the model.
    return { known: true, make: directMake ?? directModel.make, model: directModel.model, makeGiven: directMake !== null };
  }
  // Both in one field, or words around them: "Toyota Corolla", "a grey Honda Civic".
  const within = namedIn(said);
  if (within?.model) return { known: true, make: directMake ?? within.make, model: within.model, makeGiven: directMake !== null || within.makeGiven };
  const foundMake = directMake ?? within?.make ?? null;
  if (foundMake) {
    // A model nobody lists is kept after a known make only where it reads as a number ("579", "T800", "300"):
    // what is left of what was said once the make's own words are taken out of it.
    const makeWords = new Set([...key(foundMake).split(' '), ...key(saidMake ?? '').split(' ')]);
    const left = key(said)
      .split(' ')
      .filter((word) => word && !makeWords.has(word) && MAKE_BY_KEY.get(word) !== foundMake && !/^(?:a|an|the|my)$/.test(word));
    const rest = left.join(' ');
    const numbered = rest && NUMBERED_MODEL.test(rest) ? (MODEL_BY_KEY.get(rest)?.model ?? rest.toUpperCase()) : undefined;
    return { known: true, make: foundMake, ...(numbered ? { model: numbered } : {}), makeGiven: true };
  }
  return { known: false, said };
}

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/**
 * A model name as it is written, from the way it is said: number words as figures ("five" 5, "fifty" 50, "twenty
 * five" 25, "oh" 0 between figures) and spelled letters run together ("c x" CX). "c x five" is "CX 5", which the
 * list knows (rehearsal k: "2021 Mazda c x five" was refused as no model, and the vehicle asked for again). A model
 * with no spoken parts comes back as it was.
 */
export function writtenModel(said: string): string {
  const words = key(said).split(' ').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const tens = TENS.indexOf(word);
    const unit = UNITS.indexOf(word);
    if (tens >= 2) {
      const next = UNITS.indexOf(words[i + 1] ?? '');
      if (next >= 1 && next <= 9) {
        out.push(String(tens * 10 + next));
        i += 1;
      } else out.push(String(tens * 10));
    } else if (unit >= 0) out.push(String(unit));
    else if (word === 'oh' && /^\d+$/.test(out.at(-1) ?? '')) out.push('0');
    else out.push(word);
  }
  // Spelled letters run together, and figures said one by one ("one five oh") run together too.
  const joined: string[] = [];
  /** Whether the last part was built from single spelled letters only. */
  let spelling = false;
  for (const part of out) {
    const last = joined.at(-1);
    const letter = /^[a-z]$/.test(part);
    if (last !== undefined && ((letter && spelling) || (/^\d$/.test(part) && /^\d+$/.test(last)))) {
      joined[joined.length - 1] = last + part;
      continue;
    }
    spelling = letter;
    joined.push(part);
  }
  return joined.join(' ') === key(said) ? said : joined.join(' ');
}

/** Whether `make` is listed with a model of this name. */
function sharedModel(make: string, model: string): boolean {
  const wanted = key(model);
  return (MODELS_BY_MAKE[make] ?? []).some((listed) => key(listed) === wanted || key(listed).replace(/ /g, '') === wanted);
}

/** The first make and the longest model named anywhere in a text, or null. */
export function namedIn(text: string): { make: string; model?: string; makeGiven: boolean } | null {
  const words = key(text).split(' ').filter(Boolean);
  let make: string | null = null;
  let model: { make: string; model: string } | null = null;
  for (let size = 3; size >= 1; size -= 1) {
    for (let start = 0; start + size <= words.length; start += 1) {
      const phrase = words.slice(start, start + size).join(' ');
      // A bare number is a model only beside its make ("Chrysler 300"), never on its own ("300 Main Street").
      if (!model && !/^\d+$/.test(phrase)) model = MODEL_BY_KEY.get(phrase) ?? null;
      if (!make) make = MAKE_BY_KEY.get(phrase) ?? null;
    }
  }
  if (!make && !model) return null;
  if (model) return { make: make ?? model.make, model: model.model, makeGiven: make !== null };
  return { make: make!, makeGiven: true };
}

/** Every make, as it is saved: the short list for a transcriber that takes keywords. */
export function vehicleMakes(): string[] {
  return Object.keys(MODELS_BY_MAKE);
}

/** Every make and model as one list of words, for a transcriber that takes keywords. */
export function vehicleKeywords(): string[] {
  const words = new Set<string>();
  for (const [make, models] of Object.entries(MODELS_BY_MAKE)) {
    words.add(make);
    for (const model of models) if (!/^\d+$/.test(model)) words.add(model);
  }
  return [...words];
}

export type Layer1EntityType =
  | 'IBAN'
  | 'CARD'
  | 'NSS'
  | 'EMAIL'
  | 'DNI'
  | 'NIE'
  | 'CIF'
  | 'ADDRESS'
  | 'ORG'
  | 'PHONE';

export interface PiiMatch {
  type: string;
  raw: string;
  canonical: string;
  start: number;
  end: number;
  score?: number;
  source?: 'ner' | 'regex' | 'session';
  existingPlaceholder?: string;
}

interface CollectMatchesOptions {
  postTrim?: boolean;
  trimOrgStopwords?: boolean;
  requireNonSuffixOrg?: boolean;
}

interface DetectorDefinition {
  type: Layer1EntityType;
  regex: RegExp;
  validate: ((raw: string) => boolean) | null;
  normalize: (raw: string) => string | null;
  options?: CollectMatchesOptions;
}

const DNI_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';
const NIE_PREFIX_MAP: Record<string, string> = { X: '0', Y: '1', Z: '2' };
const CIF_DIGIT_ONLY = new Set(['A', 'B', 'E', 'H']);
const CIF_LETTER_ONLY = new Set(['N', 'P', 'Q', 'R', 'S', 'W']);
const CIF_CONTROL_LETTERS = 'JABCDEFGHI';

const CARD_NETWORK_REGEX = /^(?:4\d{12}(?:\d{3})?(?:\d{3})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|6(?:011|5\d{2})\d{12})$/;

const IBAN_REGEX = /(?<![A-Za-z0-9])ES\d{2}(?:[\s-]?\d){20}(?![A-Za-z0-9])/gi;
const CARD_REGEX = /(?<![\dA-Za-z])(?:\d{4}[\s-]?){3}\d{1,7}(?![\dA-Za-z])|(?<![\dA-Za-z])\d{4}[\s-]?\d{6}[\s-]?\d{5}(?![\dA-Za-z])/g;
const NSS_REGEX = /(?<![\dA-Za-z])(?:0[1-9]|[1-4]\d|5[0-3]|66)[\s/-]?\d{8}[\s/-]?\d{2}(?![\dA-Za-z])/g;
const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9])/g;
// Space before letter is restricted to uppercase [A-Z] to avoid false positives like "12345678 y".
const DNI_REGEX = /(?<![A-Za-z0-9])(?:\d{2}\.\d{3}\.\d{3}|\d{8})(?:[-]?[A-Za-z]|\s[A-Z])(?![A-Za-z0-9])/g;
const NIE_REGEX = /(?<![A-Za-z0-9])[XYZxyz][-]?\d{7}(?:[-]?[A-Za-z]|\s[A-Z])(?![A-Za-z0-9])/g;
const CIF_REGEX = /(?<![A-Za-z0-9])[ABCDEFGHJNPQRSUVWabcdefghjnpqrsuvw][-]?\d{7}[-]?[0-9A-Ja-j](?![A-Za-z0-9])/g;

const STREET_PREFIX = '(?:Calle|C\\/|C\\.|Avenida|Avda\\.?|Av\\.|Paseo|P[º°]|Plaza|Pza\\.?|Pl\\.|Ronda|Camino|Carretera|Ctra\\.?|Traves[ií]a|Travessera|Carrer|Rambla|Avinguda|Pla[çc]a|R[úu]a|Pasaje|Glorieta|Bulevar|Urbanizaci[oó]n|Urb\\.|Pol[ií]gono|Pol\\.)';
const STREET_NAME = "(?:(?:(?:de|del|la|las|los|el|y|i)[ \\t]+|(?:d'|l'))?[\\p{L}][\\p{L}'’.-]*)(?:[ \\t]+(?:(?:(?:de|del|la|las|los|el|y|i)[ \\t]+|(?:d'|l'))?[\\p{L}][\\p{L}'’.-]*)){0,5}";
const STREET_NUMBER = '(?:,?[ \\t]*(?:n\\.?[º°]|n[úu]m\\.?|num\\.?|#)?[ \\t]*\\d{1,4}[A-Za-z]?|[ \\t]+s\\/n)';
const ADDRESS_DETAILS = "(?:,[ \\t]*(?!\\d{5}\\b)(?:(?:portal|esc\\.?|escalera|planta|piso|puerta|pta\\.?|bloque|blq\\.?|bajo|entlo\\.?|entresuelo|[áa]tico|duplicado|dup\\.?|bis|izq\\.?|izda\\.?|izquierda|dcha\\.?|derecha|centro|[\\d]+(?:[º°ª”]|[o](?=[ \\t]+(?:[A-Za-z]|izq|dcha|centro|,|$)))?)(?:[ \\t]+[\\p{L}\\dº°ª-]+){0,2}))*";
const ADDRESS_POSTAL_CITY = "(?:,[ \\t]*(?:0[1-9]|[1-4]\\d|5[0-2])\\d{3}[ \\t]+[\\p{Lu}][\\p{L}'’-]+(?:[ \\t]+(?:de|del|la|las|los|el|y|i|d'|l')?[\\p{L}'’-]+){0,2})?";
const ADDRESS_REGEX = new RegExp(
  `(?<![\\p{L}\\d])(?:${STREET_PREFIX}[ \\t]+|C\\/[ \\t]*)${STREET_NAME}${STREET_NUMBER}${ADDRESS_DETAILS}${ADDRESS_POSTAL_CITY}`,
  'giu',
);

const ORG_WORD = "[\\p{Lu}][\\p{L}0-9'’.-]*";
const ORG_CONNECTOR = '(?:de|del|la|las|los|el|y|e|i|&)';
const ORG_LEGAL_SUFFIX = '(?:S\\.L\\.U\\.|S\\.L\\.P\\.|S\\.L\\.L\\.|S\\.L\\.|S\\.A\\.U\\.|S\\.A\\.D\\.|S\\.A\\.|S\\.R\\.L\\.|S\\.C\\.P\\.|S\\.C\\.|C\\.B\\.|A\\.I\\.E\\.|S\\.?[ \\t]*Coop\\.|S\\.L\\.U|S\\.L\\.P|S\\.L\\.L|S\\.L|S\\.A\\.U|S\\.A\\.D|S\\.A|S\\.R\\.L|S\\.C\\.P|C\\.B|A\\.I\\.E|SLU|SLP|SLL|SL|SAU|SAD|SA|SRL|SCP|CB|AIE)';
const ORG_LEGAL_SUFFIX_REGEX = new RegExp(
  `(?<![\\p{L}\\d])${ORG_WORD}(?:[ \\t]+(?:${ORG_CONNECTOR}[ \\t]+)?${ORG_WORD}){0,5},?[ \\t]+${ORG_LEGAL_SUFFIX}(?![\\p{L}\\d])`,
  'gu',
);

const ORG_PREFIX = '(?:Despacho|Bufete|Gestor[ií]a|Asesor[ií]a|Cl[ií]nica|Consultorio|Notar[ií]a|Procuradur[ií]a|Inmobiliaria|Farmacia|Laboratorio|Centro[ \\t]+M[eé]dico|Hospital|Fundaci[oó]n|Asociaci[oó]n|Cooperativa)';
const ORG_PREFIX_WORD = `(?!${ORG_PREFIX}(?![\\p{L}\\d]))${ORG_WORD}`;
const ORG_PREFIX_REGEX = new RegExp(
  `(?<![\\p{L}\\d])${ORG_PREFIX}(?:[ \\t]+(?:${ORG_CONNECTOR}[ \\t]+)?${ORG_PREFIX_WORD}){1,5}(?![\\p{L}\\d])`,
  'gu',
);

const ORG_NESTED_PREFIX_REGEX = new RegExp(`^.*?[ \\t]+(?:de|del)[ \\t]+(${ORG_PREFIX}[ \\t]+.*)$`, 'u');

const ORG_LEADING_STOPWORD_REGEX = /^(?:En|De|Del|El|La|Los|Las|Para|Por|Con|Sin|Sobre|Ante|Según|Entre|Desde|Hasta|A|Al|Como|Mi|Su|Tu|Nuestro|Nuestra)[ \t]+/;
const BARE_ORG_SUFFIX_REGEX = new RegExp(`^${ORG_LEGAL_SUFFIX}$`, 'u');

// Explicit Spanish mobile/landline groupings prevent matching IPv4 addresses or arbitrary punctuated numbers.
const PHONE_REGEX = /(?<![\dA-Za-z+])(?:\(\+34\)[\s.-]?|(?:\+34|0034)[\s.-]?)?(?:[6789]\d{8}|[6789]\d{2}(?:[\s.-]\d{3}){2}|[6789]\d{2}(?:[\s.-]\d{2}){3}|[89]\d[\s.-]\d{3}(?:[\s.-]\d{2}){2})(?![\dA-Za-z])/g;

export function isValidDNI(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/[.\-\s]/g, '').toUpperCase();
  const match = /^(\d{8})([A-Z])$/.exec(cleaned);
  if (!match) return false;
  const num = Number.parseInt(match[1], 10);
  return DNI_LETTERS[num % 23] === match[2];
}

export function isValidNIE(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/[-\s]/g, '').toUpperCase();
  const match = /^([XYZ])(\d{7})([A-Z])$/.exec(cleaned);
  if (!match) return false;
  const num = Number.parseInt(NIE_PREFIX_MAP[match[1]] + match[2], 10);
  return DNI_LETTERS[num % 23] === match[3];
}

export function isValidCIF(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/[-\s]/g, '').toUpperCase();
  const match = /^([ABCDEFGHJNPQRSUVW])(\d{7})([0-9A-J])$/.exec(cleaned);
  if (!match) return false;

  const [, prefix, digits, control] = match;
  let sumEven = 0;
  let sumOdd = 0;

  for (let i = 0; i < 7; i += 1) {
    const digit = Number.parseInt(digits[i], 10);
    if (i % 2 === 1) {
      sumEven += digit;
    } else {
      const doubled = digit * 2;
      sumOdd += Math.floor(doubled / 10) + (doubled % 10);
    }
  }

  const controlDigit = (10 - ((sumEven + sumOdd) % 10)) % 10;
  const expectedDigit = String(controlDigit);
  const expectedLetter = CIF_CONTROL_LETTERS[controlDigit];

  if (CIF_DIGIT_ONLY.has(prefix)) {
    return control === expectedDigit;
  }
  if (CIF_LETTER_ONLY.has(prefix)) {
    return control === expectedLetter;
  }
  return control === expectedDigit || control === expectedLetter;
}

export function isValidSpanishIBAN(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/[\s-]/g, '').toUpperCase();
  if (!/^ES\d{22}$/.test(cleaned)) return false;

  // E = 14, S = 28
  const rearranged = `${cleaned.slice(4)}1428${cleaned.slice(2, 4)}`;
  return BigInt(rearranged) % 97n === 1n;
}

export function isValidCardNumber(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const digits = raw.replace(/[\s-]/g, '');
  if (!CARD_NETWORK_REGEX.test(digits)) return false;

  let sum = 0;
  let doubleDigit = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number.parseInt(digits[i], 10);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }

  return sum % 10 === 0;
}

export function isValidSpanishNSS(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const digits = raw.replace(/[\s/-]/g, '');
  if (!/^\d{12}$/.test(digits)) return false;

  const prov = Number.parseInt(digits.slice(0, 2), 10);
  if (!((prov >= 1 && prov <= 53) || prov === 66)) return false;

  const num = Number.parseInt(digits.slice(2, 10), 10);
  const dc = Number.parseInt(digits.slice(10, 12), 10);

  const base = num < 10_000_000
    ? BigInt(prov) * 10_000_000n + BigInt(num)
    : BigInt(digits.slice(0, 10));

  return Number(base % 97n) === dc;
}

function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 9 && /^[6789]/.test(digits)) {
    return digits;
  }
  if (digits.length === 11 && /^34[6789]/.test(digits)) {
    return digits.slice(2);
  }
  if (digits.length === 13 && /^0034[6789]/.test(digits)) {
    return digits.slice(4);
  }
  return null;
}

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[,;:.]+$/, '');
}

function trimLeadingOrgStopwords(raw: string, start: number): { raw: string; start: number } {
  let trimmed = raw;
  let offset = start;

  // Avoid swallowing a person's name in phrases like "María García de Despacho Legal SL"
  const nestedMatch = ORG_NESTED_PREFIX_REGEX.exec(trimmed);
  if (nestedMatch) {
    const idx = trimmed.length - nestedMatch[1].length;
    trimmed = nestedMatch[1];
    offset += idx;
  }

  let stopMatch: RegExpExecArray | null;
  while ((stopMatch = ORG_LEADING_STOPWORD_REGEX.exec(trimmed)) !== null) {
    trimmed = trimmed.slice(stopMatch[0].length);
    offset += stopMatch[0].length;
  }

  return { raw: trimmed, start: offset };
}

function collectMatches(
  text: string,
  type: Layer1EntityType,
  regex: RegExp,
  validate: ((raw: string) => boolean) | null,
  normalize: (raw: string) => string | null,
  { postTrim = false, trimOrgStopwords = false, requireNonSuffixOrg = false }: CollectMatchesOptions = {},
): PiiMatch[] {
  const results: PiiMatch[] = [];
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    let raw = postTrim ? trimTrailingPunctuation(match[0]) : match[0];
    let start = match.index;

    if (trimOrgStopwords) {
      const stripped = trimLeadingOrgStopwords(raw, start);
      raw = stripped.raw;
      start = stripped.start;
    }

    if (!raw) {
      continue;
    }
    if (requireNonSuffixOrg && BARE_ORG_SUFFIX_REGEX.test(raw.trim())) {
      continue;
    }
    if (validate && !validate(raw)) {
      continue;
    }
    const canonical = normalize(raw);
    if (!canonical) {
      continue;
    }
    results.push({
      type,
      raw,
      canonical,
      start,
      end: start + raw.length,
    });
  }

  return results;
}

const DETECTORS: DetectorDefinition[] = [
  {
    type: 'IBAN',
    regex: IBAN_REGEX,
    validate: isValidSpanishIBAN,
    normalize: (raw) => raw.replace(/[\s-]/g, '').toUpperCase(),
  },
  {
    type: 'CARD',
    regex: CARD_REGEX,
    validate: isValidCardNumber,
    normalize: (raw) => raw.replace(/[\s-]/g, ''),
  },
  {
    type: 'NSS',
    regex: NSS_REGEX,
    validate: isValidSpanishNSS,
    normalize: (raw) => raw.replace(/[\s/-]/g, ''),
  },
  {
    type: 'EMAIL',
    regex: EMAIL_REGEX,
    validate: null,
    normalize: (raw) => raw.toLowerCase(),
  },
  {
    type: 'DNI',
    regex: DNI_REGEX,
    validate: isValidDNI,
    normalize: (raw) => raw.replace(/[.\-\s]/g, '').toUpperCase(),
  },
  {
    type: 'NIE',
    regex: NIE_REGEX,
    validate: isValidNIE,
    normalize: (raw) => raw.replace(/[-\s]/g, '').toUpperCase(),
  },
  {
    type: 'CIF',
    regex: CIF_REGEX,
    validate: isValidCIF,
    normalize: (raw) => raw.replace(/[-\s]/g, '').toUpperCase(),
  },
  {
    type: 'ADDRESS',
    regex: ADDRESS_REGEX,
    validate: null,
    normalize: (raw) => raw.trim().replace(/\s+/g, ' ').toLowerCase(),
    options: { postTrim: true },
  },
  {
    type: 'ORG',
    regex: ORG_LEGAL_SUFFIX_REGEX,
    validate: null,
    normalize: (raw) => raw.trim().replace(/\s+/g, ' ').toLowerCase(),
    options: { trimOrgStopwords: true, requireNonSuffixOrg: true },
  },
  {
    type: 'ORG',
    regex: ORG_PREFIX_REGEX,
    validate: null,
    normalize: (raw) => raw.trim().replace(/\s+/g, ' ').toLowerCase(),
    options: { postTrim: true },
  },
  {
    type: 'PHONE',
    regex: PHONE_REGEX,
    validate: null,
    normalize: normalizePhone,
  },
];

export interface DetectSpanishPiiOptions {
  ocrMode?: boolean;
}

const OCR_DIGIT_MAP: Record<string, string> = {
  O: '0',
  o: '0',
  I: '1',
  l: '1',
  '|': '1',
  S: '5',
  s: '5',
  B: '8',
};

function normalizeOcrDigits(str: string): string {
  return str.replace(/[OoIl|SsB]/g, (ch) => OCR_DIGIT_MAP[ch] ?? ch);
}

const OCR_DIGIT_CHAR = '[0-9OoIl|SsB]';
const OCR_IBAN_REGEX = new RegExp(`(?<![A-Za-z0-9])ES${OCR_DIGIT_CHAR}{2}(?:[\\s-]?${OCR_DIGIT_CHAR}){20}(?![A-Za-z0-9])`, 'gi');
const OCR_EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+[ \t]*@[ \t]*[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*[ \t]*\.[ \t]*[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9])/g;
const OCR_NSS_REGEX = new RegExp(`(?<![\\dA-Za-z])${OCR_DIGIT_CHAR}{2}[\\s/-]?${OCR_DIGIT_CHAR}{8}[\\s/-]?${OCR_DIGIT_CHAR}{2}(?![\\dA-Za-z])`, 'g');
const OCR_DNI_REGEX = new RegExp(`(?<![A-Za-z0-9])(?:${OCR_DIGIT_CHAR}{2}\\.${OCR_DIGIT_CHAR}{3}\\.${OCR_DIGIT_CHAR}{3}|${OCR_DIGIT_CHAR}{8})(?:[-]?[A-Za-z0-9]|\\s[A-Z0-9])(?![A-Za-z0-9])`, 'g');
const OCR_NIE_REGEX = new RegExp(`(?<![A-Za-z0-9])[XYZxyz][-]?${OCR_DIGIT_CHAR}{7}(?:[-]?[A-Za-z]|\\s[A-Z])(?![A-Za-z0-9])`, 'g');

interface OcrContextRule {
  type: Layer1EntityType;
  regex: RegExp;
  normalize: (val: string) => string;
  minDigits: number;
  validate?: (val: string) => boolean;
}

const BENIGN_OCR_ORG_PLACEHOLDER_REGEX = /^(?:n\/a|ningun[oa]?|no\s+aplica|pendiente|desconocid[oa]?|sin\s+datos|ninguno|-+)$/iu;

const OCR_CONTEXT_RULES: OcrContextRule[] = [
  {
    type: 'IBAN',
    regex: /(?<![A-Za-z0-9])IBAN[:\s.#-]{1,6}(ES[A-Za-z0-9](?:[\s-]?[A-Za-z0-9]){17,23})(?![A-Za-z0-9])/gi,
    normalize: (val) => val.replace(/[\s-]/g, '').toUpperCase(),
    minDigits: 12,
  },
  {
    type: 'IBAN',
    regex: /(?<![A-Za-z0-9])Cuenta[:\s.#-]{1,6}(ES[A-Za-z0-9](?:[\s-]?[A-Za-z0-9]){17,23})(?![A-Za-z0-9])/gi,
    normalize: (val) => val.replace(/[\s-]/g, '').toUpperCase(),
    minDigits: 12,
  },
  {
    type: 'CARD',
    regex: /(?<![A-Za-z0-9])Tarjeta[:\s.#-]{1,6}([0-9OoIl|SsB](?:[\s-]?[0-9OoIl|SsB]){12,18})(?![A-Za-z0-9])/gi,
    normalize: (val) => normalizeOcrDigits(val.replace(/[\s-]/g, '')),
    minDigits: 10,
  },
  {
    type: 'NSS',
    regex: /(?<![A-Za-z0-9])(?:NSS|NUSS|Seguridad\s+Social)[:\s.#-]{1,6}([0-9OoIl|SsB]{2}[\s/-]?[0-9OoIl|SsB]{8}[\s/-]?[0-9OoIl|SsB]{2})(?![A-Za-z0-9])/gi,
    normalize: (val) => normalizeOcrDigits(val.replace(/[\s/-]/g, '')),
    minDigits: 8,
  },
  {
    type: 'NIE',
    regex: /(?<![A-Za-z0-9])NIE[:\s.#-]{1,6}([XYZxyz][-]?[0-9A-Za-z]{6,8}[-]?[0-9A-Za-z])(?![A-Za-z0-9])/gi,
    normalize: (val) => val.replace(/[-\s]/g, '').toUpperCase(),
    minDigits: 5,
  },
  {
    type: 'CIF',
    regex: /(?<![A-Za-z0-9])CIF[:\s.#-]{1,6}([ABCDEFGHJNPQRSUVWabcdefghjnpqrsuvw][-]?[0-9A-Za-z]{6,8}[-]?[0-9A-Za-z])(?![A-Za-z0-9])/gi,
    normalize: (val) => val.replace(/[-\s]/g, '').toUpperCase(),
    minDigits: 5,
  },
  {
    type: 'DNI',
    regex: /(?<![A-Za-z0-9])(?:DN[Il1|]|N[Il1|]F)[:\s.#-]{1,6}((?:[0-9A-Za-z]{2}\.[0-9A-Za-z]{3}\.[0-9A-Za-z]{3}|[0-9A-Za-z]{4}[ \t]+[0-9A-Za-z]{4}|[0-9A-Za-z]{7,9})[-]?[0-9A-Za-z])(?=$|[^A-Za-z0-9]|(?:NIE|NIF|CIF|NSS|IBAN))/gi,
    normalize: (val) => val.replace(/[.\-\s]/g, '').toUpperCase(),
    minDigits: 5,
  },
  {
    type: 'ADDRESS',
    regex: /(?<![\p{L}\d])(?:Domicilio|Direcci[oó]n|Residencia)(?:[ \t]+(?:fiscal|social|postal))?[ \t]*[:][ \t]*([^\n\r]{6,120})/giu,
    normalize: (val) => val.trim().replace(/[.,;:]+$/, '').replace(/\s+/g, ' ').toLowerCase(),
    minDigits: 1,
  },
  {
    type: 'ORG',
    regex: /(?<![\p{L}\d])(?:Despacho|Bufete|Gestor[ií]a|Asesor[ií]a|Cl[ií]nica|Notar[ií]a|Empresa|Raz[oó]n[ \t]+social|Sociedad|Emisor)[ \t]*:[ \t]*([^\n\r|]{4,100})/giu,
    normalize: (val) => val.trim().replace(/[.,;:]+$/, '').replace(/\s+/g, ' ').toLowerCase(),
    minDigits: 0,
    validate: (val) => {
      const trimmed = val.trim();
      if (BENIGN_OCR_ORG_PLACEHOLDER_REGEX.test(trimmed)) return false;
      const letters = trimmed.match(/\p{L}/gu) || [];
      return letters.length >= 4;
    },
  },
];

function collectOcrNormalizedMatches(
  text: string,
  type: Layer1EntityType,
  regex: RegExp,
  validate: ((raw: string) => boolean) | null,
  normalizeCandidate: (raw: string) => string | null,
): PiiMatch[] {
  const results: PiiMatch[] = [];
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const normalized = normalizeCandidate(raw);
    if (!normalized) continue;
    if (validate && !validate(normalized)) continue;
    results.push({
      type,
      raw,
      canonical: normalized,
      start,
      end: start + raw.length,
    });
  }

  return results;
}

function collectOcrContextualMatches(text: string): PiiMatch[] {
  const results: PiiMatch[] = [];

  for (const rule of OCR_CONTEXT_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = rule.regex.exec(text)) !== null) {
      const captured = match[1];
      if (!captured) continue;
      const digitCount = (captured.match(/\d/g) || []).length;
      if (digitCount < rule.minDigits) continue;
      if (rule.validate && !rule.validate(captured)) continue;

      const offsetInFull = match[0].lastIndexOf(captured);
      if (offsetInFull < 0) continue;

      const start = match.index + offsetInFull;
      results.push({
        type: rule.type,
        raw: captured,
        canonical: rule.normalize(captured),
        start,
        end: start + captured.length,
      });
    }
  }

  return results;
}

function normalizeOcrDniCandidate(raw: string): string | null {
  const cleaned = raw.replace(/[.\-\s]/g, '').toUpperCase();
  if (cleaned.length !== 9) return null;
  const digits = normalizeOcrDigits(cleaned.slice(0, 8));
  if (!/^\d{8}$/.test(digits)) return null;
  const checkChar = cleaned[8];
  const checkCandidates = checkChar === '2'
    ? ['2', 'Z']
    : checkChar === '0'
      ? ['0', 'Q']
      : checkChar === '8'
        ? ['8', 'B']
        : [checkChar];
  for (const ch of checkCandidates) {
    const candidate = `${digits}${ch}`;
    if (isValidDNI(candidate)) return candidate;
  }
  return null;
}

function normalizeOcrNieCandidate(raw: string): string | null {
  const cleaned = raw.replace(/[-\s]/g, '').toUpperCase();
  if (cleaned.length !== 9) return null;
  const prefix = cleaned[0];
  const digits = normalizeOcrDigits(cleaned.slice(1, 8));
  if (!/^\d{7}$/.test(digits)) return null;
  return `${prefix}${digits}${cleaned[8]}`;
}

export function detectSpanishPII(
  text: string,
  { ocrMode = false }: DetectSpanishPiiOptions = {},
): PiiMatch[] {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }

  const accepted: PiiMatch[] = [];

  const pushNonOverlapping = (candidates: readonly PiiMatch[]): void => {
    for (const candidate of candidates) {
      const overlaps = accepted.some(
        (existing) => candidate.start < existing.end && candidate.end > existing.start,
      );
      if (!overlaps) {
        accepted.push(candidate);
      }
    }
  };

  for (const detector of DETECTORS) {
    const candidates = collectMatches(
      text,
      detector.type,
      detector.regex,
      detector.validate,
      detector.normalize,
      detector.options,
    );
    pushNonOverlapping(candidates);
  }

  if (ocrMode) {
    pushNonOverlapping(
      collectOcrNormalizedMatches(
        text,
        'EMAIL',
        OCR_EMAIL_REGEX,
        null,
        (raw) => raw.replace(/[ \t]+/g, '').toLowerCase(),
      ),
    );
    pushNonOverlapping(
      collectOcrNormalizedMatches(
        text,
        'IBAN',
        OCR_IBAN_REGEX,
        isValidSpanishIBAN,
        (raw) => `ES${normalizeOcrDigits(raw.replace(/[\s-]/g, '').slice(2))}`.toUpperCase(),
      ),
    );
    pushNonOverlapping(
      collectOcrNormalizedMatches(
        text,
        'NSS',
        OCR_NSS_REGEX,
        isValidSpanishNSS,
        (raw) => normalizeOcrDigits(raw.replace(/[\s/-]/g, '')),
      ),
    );
    pushNonOverlapping(
      collectOcrNormalizedMatches(
        text,
        'DNI',
        OCR_DNI_REGEX,
        isValidDNI,
        normalizeOcrDniCandidate,
      ),
    );
    pushNonOverlapping(
      collectOcrNormalizedMatches(
        text,
        'NIE',
        OCR_NIE_REGEX,
        isValidNIE,
        normalizeOcrNieCandidate,
      ),
    );
    pushNonOverlapping(collectOcrContextualMatches(text));
  }

  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

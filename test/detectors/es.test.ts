import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  detectSpanishPII,
  isValidCardNumber,
  isValidCIF,
  isValidDNI,
  isValidNIE,
  isValidSpanishIBAN,
  isValidSpanishNSS,
} from '../../src/detectors/es.ts';

describe('Spanish PII validators', () => {
  it('validates DNI check letters and rejects invalid ones', () => {
    assert.equal(isValidDNI('12345678Z'), true);
    assert.equal(isValidDNI('12.345.678-z'), true);
    assert.equal(isValidDNI('00000000T'), true);
    assert.equal(isValidDNI('12345678A'), false);
    assert.equal(isValidDNI('1234567Z'), false);
  });

  it('validates NIE prefixes X, Y, Z with module 23', () => {
    assert.equal(isValidNIE('X1234567L'), true);
    assert.equal(isValidNIE('Y-1234567-X'), true);
    assert.equal(isValidNIE('Z1234567R'), true);
    assert.equal(isValidNIE('X1234567A'), false);
    assert.equal(isValidNIE('W1234567L'), false);
  });

  it('validates CIF across all three AEAT control groups', () => {
    // Digit-only group: A, B, E, H
    assert.equal(isValidCIF('A82018474'), true);
    assert.equal(isValidCIF('A8201847D'), false); // letter not allowed for A
    assert.equal(isValidCIF('B12345674'), true);
    assert.equal(isValidCIF('B1234567D'), false);

    // Letter-only group: N, P, Q, R, S, W
    assert.equal(isValidCIF('Q2826000H'), true);
    assert.equal(isValidCIF('Q28260008'), false); // digit not allowed for Q
    assert.equal(isValidCIF('P2800000H'), true);
    assert.equal(isValidCIF('P2800000A'), false);

    // Either digit or letter group: C, D, F, G, J, U, V
    assert.equal(isValidCIF('C12345674'), true);
    assert.equal(isValidCIF('C1234567D'), true);
    assert.equal(isValidCIF('G12345674'), true);
    assert.equal(isValidCIF('G1234567D'), true);
    assert.equal(isValidCIF('G12345675'), false);
  });

  it('validates Spanish IBANs with module 97', () => {
    assert.equal(isValidSpanishIBAN('ES91 2100 0418 4502 0005 1332'), true);
    assert.equal(isValidSpanishIBAN('ES91-2100-0418-4502-0005-1332'), true);
    assert.equal(isValidSpanishIBAN('es9121000418450200051332'), true);
    assert.equal(isValidSpanishIBAN('ES90 2100 0418 4502 0005 1332'), false);
    assert.equal(isValidSpanishIBAN('FR14 2004 1010 0505 0001 3M02 606'), false);
  });

  it('validates credit card numbers with Luhn and known network prefixes', () => {
    assert.equal(isValidCardNumber('4539 1488 0343 6467'), true); // Visa
    assert.equal(isValidCardNumber('5425-2334-3010-9903'), true); // Mastercard
    assert.equal(isValidCardNumber('3782 822463 10005'), true); // Amex
    assert.equal(isValidCardNumber('4539 1488 0343 6468'), false); // Bad Luhn
    assert.equal(isValidCardNumber('1234 5678 9012 3452'), false); // Unknown prefix
  });

  it('validates Spanish NSS (TGSS mod 97) for both <10M and >=10M sequential numbers', () => {
    // < 10_000_000: prov=28, num=01234567 => TGSS base = prov * 10_000_000 + num = 281234567
    const dcSmall = String(Number((28n * 10_000_000n + 1234567n) % 97n)).padStart(2, '0');
    assert.equal(isValidSpanishNSS(`28 01234567 ${dcSmall}`), true);

    // >= 10_000_000: prov=28, num=12345678 => TGSS base = 2812345678
    const dcLarge = String(Number(2812345678n % 97n)).padStart(2, '0');
    assert.equal(isValidSpanishNSS(`28/12345678/${dcLarge}`), true);
    assert.equal(isValidSpanishNSS(`28 12345678 ${dcLarge}`), true);

    // Invalid province and invalid checksum
    assert.equal(isValidSpanishNSS(`99 12345678 ${dcLarge}`), false);
    assert.equal(isValidSpanishNSS('28 12345678 00'), dcLarge === '00');
    assert.equal(isValidSpanishNSS('28 12345678 99'), dcLarge === '99');
  });
});

describe('detectSpanishPII', () => {
  it('detects all supported Spanish PII entities in order', () => {
    const nssDc = String(Number(2812345678n % 97n)).padStart(2, '0');
    const text = [
      'Cliente DNI 12.345.678-Z,',
      'NIE Y1234567X,',
      'CIF A82018474,',
      'IBAN ES91 2100 0418 4502 0005 1332,',
      'tarjeta 4539 1488 0343 6467,',
      `NSS 28 12345678 ${nssDc},`,
      'vive en Calle de Alcalá 45, 3º B, 28014 Madrid,',
      'tel (+34) 612 345 678,',
      'fijo 91 234 56 78,',
      'email Ana.Perez@Ejemplo.ES.',
    ].join(' ');

    const matches = detectSpanishPII(text);
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'DNI', canonical: '12345678Z' },
        { type: 'NIE', canonical: 'Y1234567X' },
        { type: 'CIF', canonical: 'A82018474' },
        { type: 'IBAN', canonical: 'ES9121000418450200051332' },
        { type: 'CARD', canonical: '4539148803436467' },
        { type: 'NSS', canonical: `2812345678${nssDc}` },
        { type: 'ADDRESS', canonical: 'calle de alcalá 45, 3º b, 28014 madrid' },
        { type: 'PHONE', canonical: '612345678' },
        { type: 'PHONE', canonical: '912345678' },
        { type: 'EMAIL', canonical: 'ana.perez@ejemplo.es' },
      ],
    );
  });

  it('detects common Spanish/Catalan street addresses and avoids non-numbered mentions', () => {
    const text = 'Envía a Avda. Diagonal 640, planta 4, 08017 Barcelona. También C/ Mayor s/n.';
    const matches = detectSpanishPII(text);
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, raw: m.raw })),
      [
        { type: 'ADDRESS', raw: 'Avda. Diagonal 640, planta 4, 08017 Barcelona' },
        { type: 'ADDRESS', raw: 'C/ Mayor s/n' },
      ],
    );

    const noAddress = detectSpanishPII('Me gusta pasear por la calle cuando llueve y cruzar la plaza central.');
    assert.equal(noAddress.length, 0);

    const multiline = detectSpanishPII('Domicilio: Calle de Alcalá 45, 3º B, 28014 Madrid\nUSER: siguiente pregunta');
    assert.deepEqual(
      multiline.map((m) => ({ type: m.type, raw: m.raw })),
      [{ type: 'ADDRESS', raw: 'Calle de Alcalá 45, 3º B, 28014 Madrid' }],
    );
  });

  it('detects Spanish legal entities and firm/clinic prefixes without false positives', () => {
    const legalText = 'En Inversiones Norte S.A. facturaron a Construcciones Gómez y Hermanos, S.L. y a Gestoría López C.B.';
    const legalMatches = detectSpanishPII(legalText);
    assert.deepEqual(
      legalMatches.map((m) => ({ type: m.type, raw: m.raw })),
      [
        { type: 'ORG', raw: 'Inversiones Norte S.A.' },
        { type: 'ORG', raw: 'Construcciones Gómez y Hermanos, S.L.' },
        { type: 'ORG', raw: 'Gestoría López C.B.' },
      ],
    );

    const firmText = 'Cita en Despacho Martínez Asociados, Clínica Dental Dra. Navarro, Gestoría Ruiz & Pérez y Notaría Fernández.';
    const firmMatches = detectSpanishPII(firmText);
    assert.deepEqual(
      firmMatches.map((m) => ({ type: m.type, raw: m.raw })),
      [
        { type: 'ORG', raw: 'Despacho Martínez Asociados' },
        { type: 'ORG', raw: 'Clínica Dental Dra. Navarro' },
        { type: 'ORG', raw: 'Gestoría Ruiz & Pérez' },
        { type: 'ORG', raw: 'Notaría Fernández' },
      ],
    );

    const negativeText = 'Fui al despacho ayer. La clínica del barrio está cerrada. En la sala principal. El saldo actual.';
    assert.equal(detectSpanishPII(negativeText).length, 0);
  });

  it('supports +34 and 0034 phone formats and rejects invalid numbers', () => {
    const text = 'Válidos: +34 612 34 56 78, 0034 912345678, 612-345-678. Inválidos: 123456789, 123456789012, 192.168.1.1';
    const matches = detectSpanishPII(text);
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'PHONE', canonical: '612345678' },
        { type: 'PHONE', canonical: '912345678' },
        { type: 'PHONE', canonical: '612345678' },
      ],
    );
  });

  it('does not trigger false positives for conjunctions after 8 digits', () => {
    const matches = detectSpanishPII('Referencia 12345678 y documento 00000000 a revisar');
    assert.equal(matches.length, 0);
  });

  it('prefers IBAN over overlapping phone digits', () => {
    const base = '21006123456789000513';
    const remainder = BigInt(`${base}142800`) % 97n;
    const check = String(98n - remainder).padStart(2, '0');
    const iban = `ES${check}${base}`;
    assert.equal(isValidSpanishIBAN(iban), true);

    const matches = detectSpanishPII(`Cuenta ${iban}`);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].type, 'IBAN');
    assert.equal(matches[0].canonical, iban);
  });

  it('detects OCR-corrupted Spanish IDs only when ocrMode is enabled', () => {
    const ocrText = [
      'DNI O0O00000T',
      'IBAN ES91 21OO 0418 45O2 OOO5 1332',
      'NIF: 12345678X',
      'NSS: 28 12345678 99',
      'CIF: B12345679',
    ].join('\n');

    // Strict mode skips OCR-corrupted tokens
    const strictMatches = detectSpanishPII(ocrText, { ocrMode: false });
    assert.equal(strictMatches.length, 0);

    // OCR mode normalizes digit confusions and applies contextual fallbacks
    const ocrMatches = detectSpanishPII(ocrText, { ocrMode: true });
    assert.deepEqual(
      ocrMatches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'DNI', canonical: '00000000T' },
        { type: 'IBAN', canonical: 'ES9121000418450200051332' },
        { type: 'DNI', canonical: '12345678X' },
        { type: 'NSS', canonical: '281234567899' },
        { type: 'CIF', canonical: 'B12345679' },
      ],
    );

    // Plain words near labels must not trigger false positives
    const benignOcr = detectSpanishPII('DNI válido\nCuenta corriente activa\nDOCUMENTO IMPORTANTE', { ocrMode: true });
    assert.equal(benignOcr.length, 0);
  });

  it('catches fused DNI/NIE labels, spaced OCR emails, and ordinal OCR glitches in addresses', () => {
    const sample = [
      'DNI:12345678ZNIE:X1234567L',
      'DNl: 1234 5678Z',
      'Email: maria.garcia @ejemplo-sintetico.es',
      'Domicilio: Calle de Alcala 45, 3o B, 28014 Madrid',
      'Domicilio: Calle de Alcala 45, 3” B, 28014 Madrid',
    ].join('\n');

    const matches = detectSpanishPII(sample, { ocrMode: true });
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'DNI', canonical: '12345678Z' },
        { type: 'NIE', canonical: 'X1234567L' },
        { type: 'DNI', canonical: '12345678Z' },
        { type: 'EMAIL', canonical: 'maria.garcia@ejemplo-sintetico.es' },
        { type: 'ADDRESS', canonical: 'calle de alcala 45, 3o b, 28014 madrid' },
        { type: 'ADDRESS', canonical: 'calle de alcala 45, 3” b, 28014 madrid' },
      ],
    );
  });

  it('catches C/ addresses without space and contextual OCR-glitched address labels without false positives', () => {
    const sample = [
      'C/Alcalá 45, 28014 Madrid',
      'Domicilio: CalIe deAlcala 45, 3o B, 28014 Madrid',
      'Dirección fiscal: Avda. Diagonal 123, 08008 Barcelona',
      'Domicilio fiscal: pendiente de confirmar',
    ].join('\n');

    const matches = detectSpanishPII(sample, { ocrMode: true });
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'ADDRESS', canonical: 'c/alcalá 45, 28014 madrid' },
        { type: 'ADDRESS', canonical: 'calie dealcala 45, 3o b, 28014 madrid' },
        { type: 'ADDRESS', canonical: 'avda. diagonal 123, 08008 barcelona' },
      ],
    );
  });

  it('catches fused contextual OCR ORG labels without false positives or over-redacting', () => {
    const sample = [
      'Despacho:DespachoMartinezAsociados',
      'Empresa: Soluciones Iberia S.L. con CIF B12345674',
      'Empresa: pendiente',
      'Emisor: N/A',
    ].join('\n');

    const matches = detectSpanishPII(sample, { ocrMode: true });
    assert.deepEqual(
      matches.map((m) => ({ type: m.type, canonical: m.canonical })),
      [
        { type: 'ORG', canonical: 'despachomartinezasociados' },
        { type: 'ORG', canonical: 'soluciones iberia s.l.' },
        { type: 'CIF', canonical: 'B12345674' },
      ],
    );
  });
});

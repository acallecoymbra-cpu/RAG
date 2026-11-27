/** Validadores de formato con dígito de control: reducen falsos positivos del enmascarado. */

/** IBAN (ISO 13616): mueve los 4 primeros caracteres al final, letras → números, mod 97 = 1. */
export function isValidIban(compact: string): boolean {
  const iban = compact.toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/** Tarjeta: algoritmo de Luhn sobre 13 a 19 dígitos. */
export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const DNI_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';

/** DNI (8 dígitos + letra) o NIE (X/Y/Z + 7 dígitos + letra) españoles, con letra de control. */
export function isValidSpanishId(compact: string): boolean {
  const id = compact.toUpperCase();
  const match = /^([XYZ]?)(\d{7,8})([A-Z])$/.exec(id);
  if (!match) return false;
  const [, prefix = '', digits = '', letter] = match;
  if (prefix === '' && digits.length !== 8) return false;
  if (prefix !== '' && digits.length !== 7) return false;
  // NIE: X, Y y Z equivalen a 0, 1 y 2 delante de los dígitos.
  const prefixDigit = prefix === '' ? '' : String('XYZ'.indexOf(prefix));
  return DNI_LETTERS[Number(`${prefixDigit}${digits}`) % 23] === letter;
}

/**
 * Teléfono: con prefijo internacional, entre 8 y 15 dígitos (E.164); sin prefijo, 9 dígitos que
 * empiezan por 6, 7, 8 o 9 (numeración española).
 */
export function isPlausiblePhone(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (raw.trim().startsWith('+')) return digits.length >= 8 && digits.length <= 15;
  return digits.length === 9 && /^[6-9]/.test(digits);
}

// Maximum size of every text a visitor can send, in one place. The Server Actions refuse anything
// longer, and the form inputs use the same number as maxLength (except the password). Lengths are in characters
// (JavaScript string length, the same unit as maxLength), except the password, which is in bytes.
//
// Hashes, addresses, transaction signatures and ids aren't here: each one is matched by a regular
// expression (or uuid check) that already fixes its length.
export const LIMITS = {
  /** Supabase Auth refuses an email above 255. */
  email: 255,
  /**
   * In BYTES: Supabase Auth refuses more, because bcrypt only reads the first 72. Never a maxLength:
   * it would silently cut a pasted password. The forms show an error instead (isPasswordTooLong).
   */
  passwordBytes: 72,

  /** Long Brazilian names, with several surnames, stay well under this. */
  fullName: 150,
  /** Legal names describe the activity and carry a suffix ("... Comércio de Alimentos Ltda."). */
  legalName: 200,
  /** Shorter than the legal name by nature. */
  tradeName: 150,
  /** A label shown on the offering cards and in the sector filter. */
  sector: 100,
  /** A few paragraphs on the public offering page. The longest demo summary has 162. */
  businessSummary: 2000,

  /** "Avenida ..." with a full name and title, plus a highway or rural road description. */
  street: 200,
  /** "1234", "s/n", "km 12,5 lote 4". */
  number: 30,
  /** "Bloco B, apto 1203, fundos". */
  complement: 100,
  district: 100,
  /** The longest Brazilian city names have a little over 30. */
  city: 100,

  /** "+55 (11) 93333-4444" has 19. Only the 10 or 11 digits are stored. */
  phone: 20,
  /** "01.310-100" has 10. Only the 8 digits are stored. */
  cep: 12,
  /** A formatted CNPJ has 18, a CPF 14. The rest is room for spaces in a pasted value. */
  taxId: 24,
  /** DD/MM/YYYY in Portuguese, YYYY-MM-DD in English. */
  birthDate: 10,

  /** "9.999.999.999,99", or "9,999,999,999.99" in English. Over 100x the R$40M cap, and 16 digits in cents always fit a bigint. */
  money: 16,
  /** A percentage or a number of days: at most 3 digits, with room for spaces and "25.0". */
  wholeNumber: 10,

  /** The message a Solana wallet signs to be linked: about 260 in both languages, plus the site's domain. */
  solanaLinkMessage: 400,
} as const;

/** Res. CVM 88. Also the additional_lot CHECK (0001) and the limit in both on-chain programs. */
export const MAX_ADDITIONAL_LOT_PCT = 25;
/** Res. CVM 88. Also the window_le_180d CHECK (0001) and PRAZO_MAXIMO in both on-chain programs. */
export const MAX_WINDOW_DAYS = 180;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isPasswordTooLong(password: string): boolean {
  return new TextEncoder().encode(password).length > LIMITS.passwordBytes;
}

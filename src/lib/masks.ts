// Format masks and validations for the /perfil screen. Validation here is only
// about format/length (e.g. a CPF with 11 digits) — it doesn't check the check
// digits, since that's enough for a demo screen with no real
// backend.
import type { Locale } from "@/lib/i18n/locale";
import { LIMITS } from "@/lib/input-limits";

export function onlyDigits(value: string): string {
  return value.replace(/\D/g, "");
}

export function maskCPF(value: string): string {
  const digits = onlyDigits(value).slice(0, 11);
  return digits
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
}

export function maskCNPJ(value: string): string {
  const digits = onlyDigits(value).slice(0, 14);
  return digits
    .replace(/(\d{2})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1/$2")
    .replace(/(\d{4})(\d{1,2})$/, "$1-$2");
}

export type PersonType = "pf" | "pj";

export function maskDocument(value: string, type: PersonType): string {
  return type === "pf" ? maskCPF(value) : maskCNPJ(value);
}

// PUBLIC DISPLAY mask for the CNPJ (the public offering page) — hides the
// branch + the actual check digits (not just the last 2), only the root
// (the first 8 digits, which identify the company) stays visible. Expects 14
// digits (call it only when issuers.publish_cnpj = true and tax_id has already been read
// from the database); otherwise it returns "" so a partial value never leaks.
export function maskCnpjPublic(value: string): string {
  const digits = onlyDigits(value);
  if (digits.length !== 14) return "";
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/****-**`;
}

export function maskCEP(value: string): string {
  const digits = onlyDigits(value).slice(0, 8);
  return digits.replace(/(\d{5})(\d{1,3})$/, "$1-$2");
}

export function maskPhone(value: string): string {
  const digits = onlyDigits(value).slice(0, 11);
  if (digits.length <= 10) {
    return digits
      .replace(/(\d{2})(\d)/, "($1) $2")
      .replace(/(\d{4})(\d{1,4})$/, "$1-$2");
  }
  return digits
    .replace(/(\d{2})(\d)/, "($1) $2")
    .replace(/(\d{5})(\d{1,4})$/, "$1-$2");
}

// Typed dates follow the language: DD/MM/YYYY in Portuguese and YYYY-MM-DD in English. Not
// MM/DD/YYYY: 03/04 would be a valid date in both, and the wrong one could be stored.
export function maskBirthDate(value: string, locale: Locale): string {
  const digits = onlyDigits(value).slice(0, 8);
  if (locale === "en") {
    return digits.replace(/^(\d{4})(\d)/, "$1-$2").replace(/^(\d{4}-\d{2})(\d)/, "$1-$2");
  }
  return digits
    .replace(/(\d{2})(\d)/, "$1/$2")
    .replace(/(\d{2})(\d{1,4})$/, "$1/$2");
}

export function isValidCPF(value: string): boolean {
  return onlyDigits(value).length === 11;
}

export function isValidCNPJ(value: string): boolean {
  return onlyDigits(value).length === 14;
}

export function isValidDocument(value: string, type: PersonType): boolean {
  return type === "pf" ? isValidCPF(value) : isValidCNPJ(value);
}

export function isValidCEP(value: string): boolean {
  return onlyDigits(value).length === 8;
}

export function isValidPhone(value: string): boolean {
  const length = onlyDigits(value).length;
  return length === 10 || length === 11;
}

/** What was typed as YYYY-MM-DD (the database's format), or null if it isn't in the language's format. */
export function birthDateToIso(value: string, locale: Locale): string | null {
  if (locale === "en") return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  return /^\d{2}\/\d{2}\/\d{4}$/.test(value) ? value.split("/").reverse().join("-") : null;
}

/** The database's YYYY-MM-DD as the form of that language shows it. */
export function isoToBirthDate(iso: string, locale: Locale): string {
  return locale === "en" ? iso : iso.split("-").reverse().join("/");
}

/** A date already typed, when the person switches the language. Half a date can't be converted and is cleared. */
export function convertBirthDate(value: string, from: Locale, to: Locale): string {
  const iso = birthDateToIso(value, from);
  return iso === null ? "" : isoToBirthDate(iso, to);
}

export function isValidBirthDate(value: string, locale: Locale): boolean {
  const iso = birthDateToIso(value, locale);
  if (iso === null) return false;
  const [year, month, day] = iso.split("-").map(Number);
  if (month < 1 || month > 12) return false;
  const daysInMonth = new Date(year, month, 0).getDate();
  if (day < 1 || day > daysInMonth) return false;
  if (year < 1900) return false;
  return new Date(year, month - 1, day) <= new Date();
}

export function isValidEmail(value: string): boolean {
  return value.length <= LIMITS.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

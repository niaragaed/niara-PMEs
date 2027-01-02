// zod building blocks shared by the Server Actions. Each one takes its messages from the visitor's
// dictionary for EVERY way it can fail (wrong type and missing included), so zod's own English text
// never reaches the interface.
import { z } from "zod";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { LIMITS, MAX_WINDOW_DAYS, MS_PER_DAY } from "@/lib/input-limits";
import type { Locale } from "@/lib/i18n/locale";
import { reaisToCents } from "@/lib/money";

type ServerErrors = Dictionary["serverErrors"];

export function requiredText(e: ServerErrors, max: number, required: string) {
  return z.string(required).trim().min(1, required).max(max, e.tooLong(max));
}

export function optionalText(e: ServerErrors, max: number) {
  return z.string(e.invalidValue).trim().max(max, e.tooLong(max));
}

/** An amount typed in the format of `locale`, as cents. */
export function moneyInCents(e: ServerErrors, locale: Locale, required: string, format: string) {
  return requiredText(e, LIMITS.money, required).transform((text, ctx): bigint => {
    const cents = reaisToCents(text, locale);
    if (cents !== null) return cents;
    ctx.addIssue({ code: "custom", message: format });
    return z.NEVER;
  });
}

/** A masked field (CPF, phone, ...): `max` bounds what is typed, `isValid` checks the digits. */
export function maskedText(max: number, isValid: (value: string) => boolean, invalid: string) {
  return z.string(invalid).max(max, invalid).refine(isValid, invalid);
}

/**
 * A whole number from a form field. Not z.coerce.number(): that is Number(value), which turns "",
 * null and [] into 0 and true into 1, so a field left empty would be stored as a real 0.
 */
export function wholeNumber({ min, max, required, invalid }: { min: number; max: number; required: string; invalid: string }) {
  return z.unknown().transform((value, ctx): number => {
    const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
    const number = Number(text);
    if (text !== "" && text.length <= LIMITS.wholeNumber && Number.isInteger(number) && number >= min && number <= max) {
      return number;
    }
    ctx.addIssue({ code: "custom", message: text === "" ? required : invalid });
    return z.NEVER;
  });
}

/**
 * What every publication attempt sends, on Sepolia and on Solana. `opensAt` is the instant the row
 * stores as opens_at, so the deadline is checked against the same window as the database
 * (window_valid, window_le_180d). Both on-chain programs have the same limits (after now, at most
 * 180 days of 86,400 s), counted from the block, which comes later: the row's rule is the strictest.
 */
export function publicationAttemptFields(e: ServerErrors, opensAt: Date) {
  const invalid = e.publication.invalidDeadline;
  const open = opensAt.getTime();
  return {
    offeringId: z.string().uuid(),
    deadlineUnixSeconds: z
      .number(invalid)
      .int(invalid)
      .refine((seconds) => seconds * 1000 > open && seconds * 1000 <= open + MAX_WINDOW_DAYS * MS_PER_DAY, invalid),
  };
}

/** The deadline has its own message; anything else in an attempt never comes from the visitor's typing. */
export function publicationAttemptError(error: z.ZodError, e: ServerErrors): string {
  const onlyDeadline = error.issues.every((issue) => issue.path[0] === "deadlineUnixSeconds");
  return onlyDeadline ? e.publication.invalidDeadline : e.publication.invalidData;
}

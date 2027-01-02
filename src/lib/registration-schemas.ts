// Format validation (zod) shared by the account Server Actions — sign-up (src/app/cadastro/actions.ts)
// and the profile edit (src/app/perfil/actions.ts). Only FORMAT and size
// (src/lib/input-limits.ts) are checked here; business rules
// (the R$40M SEP cap, duplicate user_id) are enforced by the database, and each action translates
// the Postgres error. The schemas are built per request from the visitor's dictionary, so the
// field errors come back in the interface language.
import { z } from "zod";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { isValidCEP, isValidCNPJ, isValidCPF, birthDateToIso, isValidBirthDate, isValidPhone, onlyDigits } from "@/lib/masks";
import type { Locale } from "@/lib/i18n/locale";
import { LIMITS } from "@/lib/input-limits";
import { maskedText, moneyInCents, optionalText, requiredText } from "@/lib/validation";

type ServerErrors = Dictionary["serverErrors"];

export function addressFields(e: ServerErrors) {
  return {
    phone: maskedText(LIMITS.phone, isValidPhone, e.address.phone).transform(onlyDigits),
    cep: maskedText(LIMITS.cep, isValidCEP, e.address.cep).transform(onlyDigits),
    street: requiredText(e, LIMITS.street, e.address.street),
    number: requiredText(e, LIMITS.number, e.address.number),
    complement: optionalText(e, LIMITS.complement),
    district: requiredText(e, LIMITS.district, e.address.district),
    city: requiredText(e, LIMITS.city, e.address.city),
    state: z
      .string(e.address.state)
      .trim()
      .regex(/^[A-Za-z]{2}$/, e.address.state)
      .transform((value) => value.toUpperCase()),
  };
}

/** `locale` is the format the date and the amount were typed in. */
export function investorFields(e: ServerErrors, locale: Locale) {
  return {
    fullName: requiredText(e, LIMITS.fullName, e.person.fullName),
    taxId: maskedText(LIMITS.taxId, isValidCPF, e.person.cpf).transform(onlyDigits),
    birthDate: maskedText(LIMITS.birthDate, (value) => isValidBirthDate(value, locale), e.person.birthDate).transform(
      (value) => birthDateToIso(value, locale) as string,
    ),
    ...addressFields(e),
  };
}

export function issuerFields(e: ServerErrors, locale: Locale) {
  return {
    legalName: requiredText(e, LIMITS.legalName, e.company.legalName),
    tradeName: optionalText(e, LIMITS.tradeName),
    taxId: maskedText(LIMITS.taxId, isValidCNPJ, e.company.cnpj).transform(onlyDigits),
    annualRevenueReais: moneyInCents(e, locale, e.company.revenueRequired, e.moneyFormatLong),
    ...addressFields(e),
  };
}

/** The first message per field, keyed by field name (what the forms highlight). */
export function firstFieldErrors(error: z.ZodError): Partial<Record<string, string>> {
  const result: Partial<Record<string, string>> = {};
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field === "string" && !(field in result)) {
      result[field] = issue.message;
    }
  }
  return result;
}

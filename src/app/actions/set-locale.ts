"use server";

import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { LANG_COOKIE, OLD_LOCALE_COOKIE, langCookieOptions, parseLocale, visitorHost } from "@/lib/i18n/locale";

/**
 * Stores the chosen language and makes the whole layout render again, so the header and the page
 * switch together. Takes FormData because the switcher is a <form> with two submit buttons, which
 * also works without JS. The route doesn't change: the action answers on the same URL.
 */
export async function switchLocale(formData: FormData) {
  const chosen = parseLocale(formData.get("locale")?.toString());
  if (!chosen) return;

  const store = await cookies();
  store.set(LANG_COOKIE, chosen, langCookieOptions(visitorHost(await headers())));
  store.delete(OLD_LOCALE_COOKIE);

  revalidatePath("/", "layout");
}

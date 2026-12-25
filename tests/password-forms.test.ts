import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { SignUpPage } from "@/components/cadastro/SignUpPage";
import { SignInPage } from "@/components/entrar/SignInPage";
import { PartnersLoginForm } from "@/components/socios/PartnersLoginForm";
import { en } from "@/lib/i18n/en";
import { pt } from "@/lib/i18n/pt-br";
import { mountForm } from "./support/form";
import { reset, state } from "./support/state";

const EMAIL = "person@example.com";
const forms = {
  "sign-up": { component: () => SignUpPage({ initialStep: "account", email: "" }), call: "auth:signUp" },
  "sign-in": { component: () => SignInPage({ isFundraisingIntent: false }), call: "auth:signInWithPassword" },
  "partners login": { component: () => PartnersLoginForm(), call: "auth:signInWithPassword" },
};
const tooLong = {
  "73 characters": "x".repeat(73),
  "37 accented characters, 74 bytes": "é".repeat(37),
  "19 emoji, 76 bytes": "😀".repeat(19),
  "a long pasted passphrase": "correct horse battery staple ".repeat(10),
};
const accepted = { "72 characters": "x".repeat(72), "36 accented characters, 72 bytes": "é".repeat(36), "18 emoji, 72 bytes": "😀".repeat(18) };

beforeEach(reset);

for (const [name, { component, call }] of Object.entries(forms)) {
  test(`${name}: a password over 72 bytes shows the error, is never cut and is never sent`, async () => {
    for (const [locale, message] of [["pt", pt.signIn.errors.longPassword], ["en", en.signIn.errors.longPassword]] as const) {
      for (const [label, password] of Object.entries(tooLong)) {
        const form = mountForm(component, locale);
        form.paste("email", EMAIL);
        form.paste("password", password);
        await form.submit();
        const html = form.fieldHtml("password");
        assert.doesNotMatch(html, /maxlength/i);
        assert.ok(html.includes(`value="${password}"`), `${label}: ${html}`);
        assert.ok(html.includes(message) || form.alert() === message, `${locale}, ${label}: ${html}`);
        assert.deepEqual(state.calls, []);
      }
    }
  });

  test(`${name}: a password of exactly 72 bytes is sent whole`, async () => {
    for (const password of Object.values(accepted)) {
      reset();
      const form = mountForm(component, "en");
      form.paste("email", EMAIL);
      form.paste("password", password);
      await form.submit();
      assert.deepEqual(state.calls[0], { table: call, op: "auth", filters: [], values: { email: EMAIL, password } });
    }
  });
}

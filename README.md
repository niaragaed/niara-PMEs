# Niara PMEs

Site and product of the Niara platform for small and medium-sized enterprises
(SMEs, *PMEs* in Portuguese): fundraising and splitting company capital through
tokenization.

Current stage: an institutional site with a **real backend (Supabase)** for the
fundraising cycle (sign-up, sign-in, offering, investment) and **real investment
on the Sepolia testnet and on Solana Devnet** (`/investir/onchain`, transactions
actually signed with MetaMask or Phantom against the contracts deployed from
`niara-contracts-PMEs` and the `niara-pmes-solana` program). This includes the
`/negociar` showcase, where the 10 real offerings in the SME Token category appear
with the identity of fictitious demo companies (name, photo, logo): the
transaction is real, the company behind it is not. The other `/negociar`
categories keep a simulated order ticket, and the portfolio dashboard
(`/ativos`) is still 100% mock. There is also an internal dashboard restricted to
the partners (`/socios`, email allowlist) that combines real on-chain data
with Supabase demo data, always in separate sections.

The interface is available in **English and Portuguese**. It opens in English, and the language switcher in the
header changes it; the choice is shared by every Niara product ([`docs/language.md`](./docs/language.md)). See [`CLAUDE.md`](./CLAUDE.md) for the stack, architecture, design
system and the project's full rules.

## Development

Requires Node 24 (npm 11), pinned in `.nvmrc` and `package.json` (`nvm use` picks it up).

```bash
npm ci
cp .env.example .env.local   # fill in your credentials (see .env.example)
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

```bash
npm run lint      # ESLint
npx tsc --noEmit  # type check
npm test          # offline test suite (tests/)
npm run build     # production build
npm run check:db-privileges # nothing in the linked database is open to the public API roles
npm run seed:demo # issuer account + active offering + investor account ready for a demo
```

`npm run build` and `npm start` stop with a message naming the variable when the Supabase URL or anon
key is missing. The build also stops if an RPC URL with a key is in a file that visitors download
(`scripts/check-client-bundle.ts`).

Vercel previews use their own Supabase project, never production's: see
[`docs/preview-environment.md`](./docs/preview-environment.md).

`npm run check:db-privileges` is required after each migration and before each release. How to run it is
in the same guide, under "Check the privileges".

## Dependency audit

Before every release, run both. Each must report **0 vulnerabilities**:

```bash
npm run audit:prod # what the site ships
npm run audit:all  # the same, plus the development tools
```

They need the network, so they aren't part of `npm test`. Fix a finding by updating the package, or
with an entry in `overrides` when another package pins the old version. Never use
`npm audit fix --force` (it downgrades or replaces packages), an ignore list or a higher
`--audit-level`.

After any dependency change, `npm ci` must accept the lockfile with npm 10 and npm 11, on Linux and
Windows, and `npm ls --all` must not report anything as invalid.

### Overrides in `package.json`

| Entry | Why it exists | Drop it when |
|---|---|---|
| `jayson` 5 | `@solana/web3.js` 1.x asks for jayson 4, which brings vulnerable `uuid` and `stream-json` versions | the site no longer uses `@solana/web3.js` 1.x, or a 1.x release asks for jayson 5 |
| `ws@^8` | `viem` and `rpc-websockets`: at least 8.23.0, the fixed version. It must come before `ws@^7`, or npm 10 refuses the lockfile | `ws@^7` is dropped |
| `ws@^7` | `jayson`: at least 7.5.14, the fixed version, and `utf-8-validate` 6, because `ws` 7 asks for 5 and `ws` 8 brings 6 | no package asks for `ws` 7 |
| `toml` 5 | `@anchor-lang/core` asks for toml 3. It only uses it to read `Anchor.toml` in `workspace`, which the site never calls | `@anchor-lang/core` asks for toml 5.0.1 or later |

`@anchor-lang/core` is pinned to 1.2.1: the browser build of 1.2.2 requires `fs`, which breaks
`npm run build`. `tests/solana.test.ts` covers these packages, including that case.

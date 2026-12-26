// The size limits of the issuer's uploads. Not "server-only": next.config.ts and the upload
// components read the same numbers as the Server Actions.
export const ISSUER_LOGO_MAX_BYTES = 2 * 1024 * 1024;

// Slightly bigger than the logo — the banner tends to be a wider photo, but the limit stays low on
// purpose: OfferingBanner.tsx renders Storage images via a plain <img> (never next/image, see the
// comment there), so the file's weight lands straight on the loading of /negociar and /perfil.
export const ISSUER_BANNER_MAX_BYTES = 3 * 1024 * 1024;

// Next.js refuses a Server Action body over 1 MB by default. The limit counts the whole multipart
// body, so it is the largest file plus room for the boundaries and field headers (the Next.js docs
// suggest 10–20 KB). It must stay under Vercel's 4.5 MB request body limit for functions, and it
// applies to every Server Action. It also lets a file one byte over its limit reach the action,
// which answers with the localized error.
export const SERVER_ACTION_BODY_LIMIT_BYTES = ISSUER_BANNER_MAX_BYTES + 64 * 1024;

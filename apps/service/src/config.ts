// Every environment variable the paid platform reads, in one place.
//
// Nothing here throws at import time. Each subsystem reports whether it is configured, and
// the API switches the matching features off rather than failing to start — so the service
// boots and serves gameplay with no database, no Cognito pool and no Stripe keys.
import { databaseConfigured } from './db.js';

function text(name: string, fallback = ''): string { return process.env[name]?.trim() || fallback; }
function whole(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

/** Public origin, used for Stripe redirects and share links. */
export function publicUrl(): string {
  return text('COMRADE_PUBLIC_URL', 'https://projectcomrade.co.uk').replace(/\/$/, '');
}

const BETA_PUBLIC_ORIGIN = 'https://beta.projectcomrade.co.uk';

export function betaDeployment(): boolean {
  return text('COMRADE_CHANNEL') === 'beta' || publicUrl() === BETA_PUBLIC_ORIGIN;
}

export function managedBetaMigrations(): boolean {
  return betaDeployment() && text('COMRADE_BETA_MANAGED_MIGRATIONS') === 'true';
}

/** Browsers always send an Origin for a WebSocket handshake. */
export function allowsWebSocketOrigin(origin: string | undefined): boolean {
  return !betaDeployment() || origin === undefined || origin === BETA_PUBLIC_ORIGIN;
}

export const cognito = {
  region: () => text('COGNITO_REGION', 'eu-west-2'),
  userPoolId: () => text('COGNITO_USER_POOL_ID'),
  clientId: () => text('COGNITO_CLIENT_ID'),
  /** Only set when the app client was created with a secret; SECRET_HASH is then required. */
  clientSecret: () => text('COGNITO_CLIENT_SECRET'),
  configured: () => !!(text('COGNITO_USER_POOL_ID') && text('COGNITO_CLIENT_ID')),
  endpoint: () => `https://cognito-idp.${text('COGNITO_REGION', 'eu-west-2')}.amazonaws.com/`,
  jwksUrl: () => `https://cognito-idp.${text('COGNITO_REGION', 'eu-west-2')}.amazonaws.com/${text('COGNITO_USER_POOL_ID')}/.well-known/jwks.json`,
  issuer: () => `https://cognito-idp.${text('COGNITO_REGION', 'eu-west-2')}.amazonaws.com/${text('COGNITO_USER_POOL_ID')}`,
};

export const stripe = {
  secretKey: () => text('STRIPE_SECRET_KEY'),
  webhookSecret: () => text('STRIPE_WEBHOOK_SECRET'),
  configured: () => !!text('STRIPE_SECRET_KEY'),
  /** Enables Stripe Tax on Checkout so UK VAT is calculated and shown. */
  automaticTax: () => text('STRIPE_AUTOMATIC_TAX', 'false') === 'true',
  /** Lets Checkout accept promotion codes. */
  promotionCodes: () => text('STRIPE_PROMOTION_CODES', 'true') === 'true',
};

export const ads = {
  /** House-fallback length when the Ad Placement API does not fill. */
  seconds: () => whole('COMRADE_AD_SECONDS', 30),
  /** AdSense is wired in the web app; the service always treats advertising as configured. */
  configured: () => true,
  house: () => ({
    headline: text('COMRADE_HOUSE_HEADLINE', 'Skip the advertisements'),
    body: text('COMRADE_HOUSE_BODY', 'Bronze removes the pre-match break and unlocks unlimited Classic play.'),
    cta: text('COMRADE_HOUSE_CTA', 'See the tiers'),
    href: text('COMRADE_HOUSE_HREF', '/tiers'),
  }),
};

/** SES for PW25 notification email. Requires AWS credentials in the environment —
 *  the service deliberately holds no SDK; calls are SigV4-signed fetch requests. */
export const ses = {
  region: () => text('COMRADE_SES_REGION', cognito.region()),
  fromAddress: () => text('COMRADE_SES_FROM'),
  fromName: () => text('COMRADE_SES_FROM_NAME', 'COMRADE'),
  configured: () => !!(text('COMRADE_SES_FROM') && text('AWS_ACCESS_KEY_ID') && text('AWS_SECRET_ACCESS_KEY')),
};

/** Web Push (PW25/THU-2451): VAPID keys identify this service to push services.
 *  Generate once with `npx web-push generate-vapid-keys`; without all three the
 *  channel reports 'push-unconfigured' rather than pretending to send. */
export const vapid = {
  publicKey: () => text('COMRADE_VAPID_PUBLIC_KEY'),
  privateKey: () => text('COMRADE_VAPID_PRIVATE_KEY'),
  subject: () => text('COMRADE_VAPID_SUBJECT', 'mailto:ops@projectcomrade.co.uk'),
  configured: () => !!(text('COMRADE_VAPID_PUBLIC_KEY') && text('COMRADE_VAPID_PRIVATE_KEY')),
};

/** Bumped whenever the terms change, so acceptance can be re-requested. */
export function termsVersion(): string { return text('COMRADE_TERMS_VERSION', '2026-10-30'); }

/** Secret used to sign the guest cookie. Generated per boot when unset, which simply means
 *  guest allowances reset on deploy — acceptable, and better than a predictable default. */
export function guestSecret(): string { return text('COMRADE_GUEST_SECRET', bootSecret); }
const bootSecret = Math.random().toString(36).slice(2) + Date.now().toString(36);

/** Cookies are Secure unless explicitly relaxed for local http development. */
export function cookieSecure(): boolean { return text('COMRADE_COOKIE_INSECURE') !== 'true'; }

/**
 * Persistent-world guest policy (MMO_ALLOW_GUESTS):
 *  - unset / '0' / 'false' → guests disabled when platform auth is on;
 *  - '1' / 'true' → guests allowed, no connection cap (legacy beta behaviour);
 *  - integer ≥ 2 → guests allowed with at most that many concurrent guest
 *    WebSocket connections (the gateway closes extras with 1013).
 */
export function mmoGuestPolicy(): 'disabled' | 'open' | number {
  const raw = text('MMO_ALLOW_GUESTS').toLowerCase();
  if (raw === '' || raw === '0' || raw === 'false') return 'disabled';
  if (raw === '1' || raw === 'true') return 'open';
  const n = Number(raw);
  return Number.isInteger(n) && n >= 2 ? n : 'disabled';
}

/** Accounts, quotas and billing all need the database; without it the platform stays open. */
export function platformEnabled(): boolean { return databaseConfigured(); }
export function authEnabled(): boolean { return platformEnabled() && cognito.configured(); }
export function billingEnabled(): boolean { return authEnabled() && stripe.configured(); }

/** A snapshot for /health and the ops log, with no secret values in it. */
export function configSummary() {
  return {
    database: databaseConfigured(), cognito: cognito.configured(), stripe: stripe.configured(),
    adsense: ads.configured(), publicUrl: publicUrl(), termsVersion: termsVersion(),
    // The persistent world runs only where its database is configured (beta);
    // the site shows its entry link only when this is true.
    world: !!process.env.MMO_DATABASE_URL?.trim(),
  };
}

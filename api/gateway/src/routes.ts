/**
 * The public API map. Auth:
 *   none     - no token needed (sign-in, public content, Telegram webhook)
 *   optional - client token used when present (feed shows the caller's favourites)
 *   client   - Kalito client token (Telegram sign-in) required
 *   staff    - Keycloak token of the makon-staff realm required (admin panel only)
 */
export type Auth = 'none' | 'optional' | 'client' | 'staff';
export type Upstream = 'accounts' | 'listings' | 'radar' | 'operations' | 'bot' | 'pipeline';
export type Route = { prefix: RegExp; upstream: Upstream; auth: Auth };

export const ROUTES: Route[] = [
  // Accounts
  { prefix: /^\/v1\/auth\/telegram$/, upstream: 'accounts', auth: 'none' },
  { prefix: /^\/v1\/auth\/web\/(config|start|verify|poll|telegram|webapp|handoff|refresh|logout)$/, upstream: 'accounts', auth: 'none' },
  { prefix: /^\/v1\/me$/, upstream: 'accounts', auth: 'client' },
  { prefix: /^\/v1\/me\/(web-handoff|sessions|agency)(\/|$)/, upstream: 'accounts', auth: 'client' },
  { prefix: /^\/v1\/me\/(register|realtor-application|referral|promo|experiments|events)$/, upstream: 'accounts', auth: 'client' },
  { prefix: /^\/v1\/plans$/, upstream: 'accounts', auth: 'client' },
  { prefix: /^\/v1\/admin\/(marketing|campaigns|promo|experiments|money|plans|subscriptions|payments)(\/|$)/, upstream: 'accounts', auth: 'staff' },
  { prefix: /^\/v1\/admin\/export\/payments\.csv$/, upstream: 'accounts', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(clients|realtors|staff)(\/|$)/, upstream: 'accounts', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(stats|audit)\/accounts$/, upstream: 'accounts', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(analytics\/accounts|export\/clients\.csv)$/, upstream: 'accounts', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(analytics\/listings|export\/(listings|complexes)\.csv)$/, upstream: 'listings', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(analytics\/radar|export\/requests\.csv)$/, upstream: 'radar', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(analytics\/pipeline|export\/pipeline-runs\.csv)$/, upstream: 'operations', auth: 'staff' },
  { prefix: /^\/v1\/admin\/ai\/extract$/, upstream: 'pipeline', auth: 'staff' },
  { prefix: /^\/v1\/admin\/ai\/usage$/, upstream: 'operations', auth: 'staff' },
  // Listings
  // The catalogue is for signed-in clients only (the mini-app always signs in with Telegram first): an anonymous
  // script cannot walk it, and each account has an hourly read budget in the gateway. Districts stay public (cabinet).
  { prefix: /^\/v1\/districts$/, upstream: 'listings', auth: 'none' },
  // Public price map (marketing site): aggregates only, cached; its own per-IP budget in the gateway.
  { prefix: /^\/v1\/public\/hex-prices$/, upstream: 'listings', auth: 'none' },
  { prefix: /^\/v1\/districts\/prices$/, upstream: 'listings', auth: 'client' },
  { prefix: /^\/v1\/(listings|search|collections|banners)(\/|$)/, upstream: 'listings', auth: 'client' },
  { prefix: /^\/v1\/admin\/(collections|banners)(\/|$)/, upstream: 'listings', auth: 'staff' },
  { prefix: /^\/v1\/me\/favorites(\/|$)/, upstream: 'listings', auth: 'client' },
  { prefix: /^\/v1\/me\/listings(\/|$)/, upstream: 'listings', auth: 'client' },
  { prefix: /^\/v1\/agency\/(listings|stats)$/, upstream: 'listings', auth: 'client' },
  { prefix: /^\/v1\/admin\/moderation$/, upstream: 'listings', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(listings|reports|duplicates|districts|complexes|agents|selection)(\/|$)/, upstream: 'listings', auth: 'staff' },
  { prefix: /^\/v1\/admin\/(stats|audit)\/listings$/, upstream: 'listings', auth: 'staff' },
  { prefix: /^\/v1\/admin\/stats\/followups$/, upstream: 'listings', auth: 'staff' },
  // Radar
  { prefix: /^\/v1\/me\/(radar|requests|offers|sent-offers)(\/|$)/, upstream: 'radar', auth: 'client' },
  { prefix: /^\/v1\/requests\//, upstream: 'radar', auth: 'client' },
  { prefix: /^\/v1\/admin\/(requests|radar)(\/|$)/, upstream: 'radar', auth: 'staff' },
  { prefix: /^\/v1\/admin\/audit\/radar$/, upstream: 'radar', auth: 'staff' },
  // Operations
  { prefix: /^\/v1\/content\/[a-z0-9_.]+$/, upstream: 'operations', auth: 'none' },
  { prefix: /^\/v1\/me\/tickets$/, upstream: 'operations', auth: 'client' },
  // AI advisor (the robot in the mini-app)
  { prefix: /^\/v1\/me\/ai\/(advisor(\/reset)?|tts)$/, upstream: 'operations', auth: 'client' },
  { prefix: /^\/v1\/admin\/(sources|pipeline|parsers|settings|content|tickets)(\/|$)/, upstream: 'operations', auth: 'staff' },
  { prefix: /^\/v1\/admin\/audit\/operations$/, upstream: 'operations', auth: 'staff' },
  // Telegram bot webhook (the bot checks Telegram's secret token header)
  { prefix: /^\/v1\/telegram\/webhook$/, upstream: 'bot', auth: 'none' },
];

export function findRoute(path: string): Route | undefined {
  if (path.includes('..') || path.includes('//')) return undefined;
  return ROUTES.find(r => r.prefix.test(path));
}

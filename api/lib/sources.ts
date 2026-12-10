/**
 * Every place an ad can come from, in one list. Telegram channels go straight to the catalogue; listing
 * sites (parsers in ai/pipeline/pipeline/parsers) first wait as candidates for the selection pass.
 * Adding a site: its parser module, a row in operations.parser (migration), the SQL checks on
 * listings.post / listings.candidate (migration), and its name here.
 */
export const LISTING_SITES = ['olx', 'joymee', 'johny', 'uybor', 'realt24', 'myijara', 'realting', 'hata', 'birbir'] as const;
export type ListingSite = typeof LISTING_SITES[number];
export const SOURCES = ['telegram', ...LISTING_SITES] as const;
export type Source = typeof SOURCES[number];


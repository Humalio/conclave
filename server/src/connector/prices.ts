/**
 * What a model costs per million tokens, by model family, and the euro rate: the one place the hub's estimated cost comes from
 * (docs/connector.md, "Estimated cost"). The defaults are the published API list prices on PRICES_DATE; a price set in the
 * hub's config for an exact model id wins over its family. A model that matches no family has no price, and the estimate then
 * says so instead of counting it as free.
 */
import type { ModelPrice } from './connector.js';

/** When these prices were last checked against the published list. */
export const PRICES_DATE = '2026-11-23';
/** Euros for one US dollar, kept next to the prices and dated with them. */
export const EUR_PER_USD = 0.92;

/** Longest family name first, matched anywhere in the model id (for example claude-sonnet-4-5 is the sonnet family). */
export const FAMILY_PRICES: Record<string, ModelPrice> = {
  opus: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
  sonnet: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  haiku: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
};

export function priceOf(model: string, exact: Record<string, ModelPrice> = {}): ModelPrice | null {
  if (exact[model]) return exact[model]!;
  const m = model.toLowerCase();
  const fam = Object.keys(FAMILY_PRICES).find((f) => m.includes(f));
  return fam ? FAMILY_PRICES[fam]! : null;
}

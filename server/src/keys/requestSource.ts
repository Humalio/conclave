import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The client address of the HTTP request being handled, set once per request in app.ts, so code deep in a call (a key
 * check) can name where a call came from without every caller passing it down. Empty outside a request. `ip` is read when
 * asked, not copied at the start: a registered relay replaces the request's address later in the same request (docs/relay.md).
 */
export const requestSource = new AsyncLocalStorage<{ readonly ip: string | null }>();

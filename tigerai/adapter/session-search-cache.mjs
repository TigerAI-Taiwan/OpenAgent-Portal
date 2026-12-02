// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { AsyncLocalStorage } from "node:async_hooks";

/** @template T
 * @typedef {{ sessions: Map<string, T>, textChars: number }} Cache
 */
const key = Symbol.for("tigerai.session-search");
const stores = /** @type {Record<symbol, {
  generation: number, cache: Cache<unknown>, context: AsyncLocalStorage<number>
}>} */ (/** @type {unknown} */ (globalThis));
const shared = stores[key] ??= { generation: 0, cache: { sessions: new Map(), textChars: 0 }, context: new AsyncLocalStorage() };

/** @template T
 * @returns {Cache<T>}
 */
export function searchCache() {
  const current = () => {
    const generation = shared.context.getStore();
    return generation === undefined || generation === shared.generation;
  };
  // Stale readers can finish, but their cache writes are discarded.
  const sink = /** @type {Map<string, T>} */ (new Map());
  sink.set = () => sink;
  return {
    get sessions() { return current() ? /** @type {Map<string, T>} */ (shared.cache.sessions) : sink; },
    get textChars() { return current() ? shared.cache.textChars : 0; },
    set textChars(value) { if (current()) shared.cache.textChars = value; },
  };
}

export function invalidateSearch() {
  shared.generation++;
  shared.cache = { sessions: new Map(), textChars: 0 };
}

export function searchGeneration() { return shared.generation; }

/** @template T
 * @param {number} generation
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
export function withinSearchGeneration(generation, read) {
  return shared.context.run(generation, read);
}

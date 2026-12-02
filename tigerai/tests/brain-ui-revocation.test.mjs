// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { brainRequestSignal, fetchBrain, getMeState, meReady, subscribeMe, useMe } from "../ui/me.ts";

test("useMe renders with a window stub that has no event listeners", (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  });

  const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(null, { status: 404 })));
  function Status() {
    return createElement("span", null, useMe().status);
  }
  assert.equal(renderToStaticMarkup(createElement(Status)), "<span>loading</span>");
  assert.equal(fetch.mock.callCount(), 0);
});

test("Brain API denials clear capability and abort in-flight browser requests; focus refreshes /me", async (t) => {
  const browser = new EventTarget();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: browser, configurable: true });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  });

  let allowed = true;
  let meCalls = 0;
  let pending;
  t.mock.method(globalThis, "fetch", async (url, { signal } = {}) => {
    if (url === "/api/tg/me") {
      meCalls++;
      return Response.json({ id: "reader", role: "member", ...(allowed && { canUseBrain: true }) });
    }
    if (url === "/api/tg/brain/entries") {
      pending = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return new Response(null, { status: Number(url.split("/").at(-1)) });
  });

  const api = (path) => fetchBrain(`/api/tg/${path}`, { signal: brainRequestSignal() });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const unsubscribe = subscribeMe(() => {});
  const unsubscribeOther = subscribeMe(() => {});
  let subscribed = true;
  t.after(() => { if (subscribed) unsubscribeOther(); });
  unsubscribe();
  assert.equal((await meReady()).me.canUseBrain, true);
  for (const status of [401, 403, 404]) {
    const entries = assert.rejects(api("brain/entries"), { name: "AbortError" });
    const denied = api(`brain/test/${status}`);
    assert.ok(pending);
    await assert.rejects(denied, { name: "AbortError" });
    await entries;
    assert.equal(pending.aborted, true);
    await settle();
    assert.equal(getMeState().me.canUseBrain, true);
  }
  allowed = false;
  browser.dispatchEvent(new Event("focus"));
  await settle();
  assert.equal(getMeState().me.canUseBrain, undefined);
  assert.equal(meCalls, 5);
  unsubscribeOther();
  subscribed = false;
  browser.dispatchEvent(new Event("focus"));
  assert.equal(meCalls, 5);
});

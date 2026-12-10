// Fork-owned (issue #406): the module that owns posthog-js initialization. It is reached solely through a
// dynamic import() from posthog-analytics.tsx, and only when isCloud() && isPostHogEnabled(). posthog-js has
// two static importers in the fork — this module and the ee PosthogUser (posthog-js/react) — but BOTH are
// reached only via dynamic import(), so posthog-js never lands on the eager import graph and a self-hosted
// visitor never downloads or evaluates it. CLOUD is a runtime value (window.CONFIG), so this is necessarily a
// runtime dynamic import, not a build-time drop.
import posthog from "posthog-js";
import { getPostHogHost, getPostHogKey } from "@/lib/config.ts";

let initialized = false;

// A URL never leaves the page with its fragment: a fragment can carry a one-time sign-in credential, and posthog
// records the full `location.href` in event properties, `$set_once`, the `$session_entry_*` properties, the keys of
// `$heatmap_data`, and two persisted records that its `/flags` request and later events read back.
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\//i;
const PERSISTED_URL_RECORDS = ["$initial_person_info", "$client_session_props"];
const MAX_DEPTH = 16;

const withoutFragment = (value: string): string => {
  const hash = value.indexOf("#");
  return hash >= 0 && ABSOLUTE_URL.test(value) ? value.slice(0, hash) : value;
};

// Scrubs every absolute-URL string and object key in place, at any depth. Two keys that collapse into one (heatmap
// buffers for `page#a` and `page#b`) keep both arrays.
function scrubUrls(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return withoutFragment(value);
  if (depth > MAX_DEPTH || value === null || typeof value !== "object")
    return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      value[i] = scrubUrls(value[i], depth + 1);
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const bag = value as Record<string, unknown>;
  for (const key of Object.keys(bag)) {
    const scrubbed = scrubUrls(bag[key], depth + 1);
    const cleanKey = withoutFragment(key);
    if (cleanKey === key) {
      bag[key] = scrubbed;
      continue;
    }
    delete bag[key];
    const existing = bag[cleanKey];
    bag[cleanKey] =
      Array.isArray(existing) && Array.isArray(scrubbed)
        ? [...existing, ...scrubbed]
        : scrubbed;
  }
  return bag;
}

// posthog writes the persisted records inside `capture()`, before it calls `before_send` in the same synchronous
// call, so rewriting them here keeps the fragment out of the cookie, local storage and the next `/flags` request.
function scrubPersistedUrls(): void {
  const persistence = posthog.persistence;
  if (!persistence) return;
  for (const key of PERSISTED_URL_RECORDS) {
    const stored = persistence.props[key];
    if (stored === undefined) continue;
    const text = JSON.stringify(stored);
    const scrubbed = scrubUrls(JSON.parse(text));
    if (JSON.stringify(scrubbed) !== text)
      persistence.register({ [key]: scrubbed });
  }
}

// posthog `before_send`: drop the fragment from every URL in the event and in posthog's persisted URL records.
export function stripFragments<T extends object | null>(event: T): T {
  scrubPersistedUrls();
  return scrubUrls(event) as T;
}

// Initialize the global posthog singleton once. Idempotent, so a re-run of the calling effect is a no-op. It waits
// for an address without a fragment: posthog reads and persists the address at init, outside `before_send`'s reach.
// Returns whether posthog is initialized.
export function initPostHog(): boolean {
  if (initialized) return true;
  if (window.location.hash) return false;
  initialized = true;
  posthog.init(getPostHogKey(), {
    api_host: getPostHogHost(),
    defaults: "2025-05-24",
    disable_session_recording: true,
    capture_pageleave: false,
    before_send: stripFragments,
  });
  return true;
}

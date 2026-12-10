// Fork-owned (issue #406): the module that owns posthog-js initialization. It is reached solely through a
// dynamic import() from posthog-analytics.tsx, and only when isCloud() && isPostHogEnabled(). posthog-js has
// two static importers in the fork — this module and the ee PosthogUser (posthog-js/react) — but BOTH are
// reached only via dynamic import(), so posthog-js never lands on the eager import graph and a self-hosted
// visitor never downloads or evaluates it. CLOUD is a runtime value (window.CONFIG), so this is necessarily a
// runtime dynamic import, not a build-time drop.
import posthog from "posthog-js";
import { getPostHogHost, getPostHogKey } from "@/lib/config.ts";

let initialized = false;

// A URL-bearing property keeps its path and query but never its fragment: a fragment can carry a one-time sign-in
// credential, and posthog's default capture records the full `location.href`.
const URL_PROPERTIES = [
  "$current_url",
  "$referrer",
  "$initial_current_url",
  "$initial_referrer",
  "$prev_pageview_url",
  "$pathname",
];

const withoutFragment = (value: unknown): unknown =>
  typeof value === "string" ? value.replace(/#.*$/s, "") : value;

// posthog `before_send`: scrub the fragment from every URL property of an event (top level and `$set`/`$set_once`).
export function stripFragments<T extends { properties?: Record<string, unknown> } | null>(
  event: T,
): T {
  if (!event?.properties) return event;
  const scrub = (bag: Record<string, unknown>) => {
    for (const key of URL_PROPERTIES) if (key in bag) bag[key] = withoutFragment(bag[key]);
  };
  scrub(event.properties);
  for (const nested of ["$set", "$set_once"]) {
    const bag = event.properties[nested];
    if (bag && typeof bag === "object") scrub(bag as Record<string, unknown>);
  }
  return event;
}

// Initialize the global posthog singleton once. Idempotent, so a re-run of the calling effect is a no-op.
export function initPostHog(): void {
  if (initialized) return;
  initialized = true;
  posthog.init(getPostHogKey(), {
    api_host: getPostHogHost(),
    defaults: "2025-05-24",
    disable_session_recording: true,
    capture_pageleave: false,
    before_send: stripFragments,
  });
}

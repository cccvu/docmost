/**
 * An integrator identity's opaque externalId (never a Docmost id), shared by every service-bridge DTO that names one.
 * No `g`/`y` flag, so `test()` keeps no state between calls.
 */
export const EXTERNAL_ID = /^[A-Za-z0-9._+-]{1,128}$/;

/** The validation message for an externalId-shaped field, e.g. `externalIdMessage('actorExternalId')`. */
export const externalIdMessage = (field: string): string =>
  `${field} must be 1-128 chars of [A-Za-z0-9._+-]`;

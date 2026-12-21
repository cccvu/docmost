/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The response header that says whether the PDP enforces a write yet: `confirmed` or `pending`; absent means unknown,
 * never confirmed. Set by the narrowing routes' settle interceptor and by the creates of a restricted page. A leaf
 * module, so a setter does not pull the live-session revalidator's gateway graph in with the name.
 */
export const AUTHZ_PROPAGATION_HEADER = 'Authz-Propagation';

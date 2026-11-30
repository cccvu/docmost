import { createContext, useContext } from "react";

/**
 * True inside a shell that already renders the source offer (wiki-v2 #973). A page nested in such a shell (for
 * example `Error404` inside `ShareShell`) reads it and leaves out its own footer, so the link never shows twice.
 * The provider is `SourceOfferScope` in `components/source-code-link.tsx`.
 */
export const SourceOfferScopeContext = createContext(false);

export function useSourceOfferInScope(): boolean {
  return useContext(SourceOfferScopeContext);
}

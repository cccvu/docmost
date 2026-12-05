import { useMemo, useSyncExternalStore } from "react";
import { getCodeLanguages, subscribeCodeLanguages } from "./lowlight";

/**
 * CCC (issue #407): the code-block language list, re-rendering when the lazy grammars register. The
 * refresh transaction alone does not re-render a ReactNodeView (its node is unchanged), and Mantine's
 * Select shows nothing for a value missing from `data`, so without this a block's language would read
 * "auto" until the user touched it.
 *
 * #715: `current` (the block's own language) leads the list while it is not registered: before the
 * load, after a failed load, or for a name no grammar provides. Otherwise the registered list as is.
 */
export function useCodeLanguages(current?: string | null): string[] {
  const languages = useSyncExternalStore(
    subscribeCodeLanguages,
    getCodeLanguages,
  );
  return useMemo(
    () =>
      current && !languages.includes(current)
        ? [current, ...languages]
        : languages,
    [current, languages],
  );
}

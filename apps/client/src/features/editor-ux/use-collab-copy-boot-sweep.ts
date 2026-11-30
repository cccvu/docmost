import { useEffect, useState } from "react";
import { settlesWithin } from "./collab-epoch";
import { BOOT_SWEEP_WAIT_MS, sweepCollabCopiesAtBoot } from "./collab-local-copy";

/**
 * CCC fork addition (cccvu/wiki-v2#867) — user-provider.tsx (seam §167): true once the boot sweep for `userId` has
 * retried the pending names, or BOOT_SWEEP_WAIT_MS ran out, so the signed-in tree (and every editor) mounts only after
 * it. The rest of the sweep (other users' and legacy copies, which no editor opens) runs on in the background. A new
 * user id starts over.
 */
export function useCollabCopyBootSweep(userId: string | null | undefined): boolean {
  const [sweptFor, setSweptFor] = useState<string | null>(null);
  useEffect(() => {
    if (!userId) return;
    let live = true;
    void settlesWithin(sweepCollabCopiesAtBoot(userId).ready, BOOT_SWEEP_WAIT_MS).then(() => {
      if (live) setSweptFor(userId);
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return !!userId && sweptFor === userId;
}

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import platformApi from "@/lib/platform-client";
import { userAtom } from "@/features/user/atoms/current-user-atom";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";

// NOT upstream Docmost code: in remote mode the Docmost email is a synthetic address, so the Share → Access picker
// and grant rows read people's real addresses from the platform, which returns them only to a workspace or space
// administrator.

export const PEOPLE_BATCH = 50;
const NONE: ReadonlyMap<string, string> = new Map();

type PeopleAnswer = { viewer: string; people: Array<{ id: string; email: string }> };
type PeopleEmails = { viewer: string | null; emails: ReadonlyMap<string, string> };

/** False for anything but a plain address, and for a private-use `.internal` domain (the synthetic account addresses). */
export function isDisplayableEmail(email: unknown): email is string {
  if (typeof email !== "string") return false;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return false;
  const domain = email.slice(at + 1).trim().toLowerCase().replace(/\.+$/, "");
  return domain !== "internal" && !domain.endsWith(".internal");
}

async function fetchPeopleEmails(spaceId: string, ids: string[]): Promise<PeopleEmails> {
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += PEOPLE_BATCH) batches.push(ids.slice(i, i + PEOPLE_BATCH));
  // Any failed batch fails the whole read: a partial answer is never shown.
  const answers = await Promise.all(
    batches.map((batch) =>
      platformApi.get<PeopleAnswer>(`/admin/spaces/${encodeURIComponent(spaceId)}/people`, {
        params: { ids: batch.join(",") },
      }),
    ),
  );
  const asked = new Set(ids);
  const viewers = new Set(answers.map((res) => res.data?.viewer));
  const emails = new Map<string, string>();
  for (const res of answers) {
    for (const person of res.data?.people ?? []) {
      if (asked.has(person?.id) && isDisplayableEmail(person.email)) emails.set(person.id, person.email);
    }
  }
  const [viewer] = viewers;
  return { viewer: viewers.size === 1 && typeof viewer === "string" ? viewer : null, emails };
}

/**
 * Real addresses for the given people of a space, by Docmost user id. Empty in native mode, and empty unless the
 * latest read succeeded for the current user: an error (401, 403, 503) or an answer for someone else shows none.
 * While a changed set of people loads, the last successful answer for the same user and space stays shown for the
 * people still asked about, so rows do not jump under the pointer; it never crosses a user or space change.
 */
export function useSpacePeopleEmails(
  spaceId: string | undefined,
  people: ReadonlyArray<{ id: string }> | undefined,
): ReadonlyMap<string, string> {
  const userId = useAtomValue(userAtom)?.id;
  const ids = [...new Set((people ?? []).map((p) => p.id))].sort();
  const enabled = !isNativeAuthEnabled() && !!userId && !!spaceId && ids.length > 0;

  const { data, status, isPlaceholderData } = useQuery({
    queryKey: ["space-people-emails", userId, spaceId, ids],
    queryFn: () => fetchPeopleEmails(spaceId as string, ids),
    enabled,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
    // TanStack hands over the last query that ever held data, even one whose latest read failed: only a query
    // that last succeeded, for the same user and space, may stand in.
    placeholderData: (previous, previousQuery) => {
      const [, prevUser, prevSpace] = previousQuery?.queryKey ?? [];
      const ok = previousQuery?.state.status === "success" && prevUser === userId && prevSpace === spaceId;
      return ok ? previous : undefined;
    },
  });

  const idsKey = ids.join(",");
  const shown = useMemo(() => {
    if (!data || !isPlaceholderData) return data?.emails ?? NONE;
    const current = new Map<string, string>();
    for (const id of idsKey.split(",")) {
      const email = data.emails.get(id);
      if (email !== undefined) current.set(id, email);
    }
    return current;
  }, [data, isPlaceholderData, idsKey]);

  // A failed refetch keeps `data` but sets `status` to "error".
  if (!enabled || status !== "success" || !data || data.viewer !== userId) return NONE;
  return shown;
}

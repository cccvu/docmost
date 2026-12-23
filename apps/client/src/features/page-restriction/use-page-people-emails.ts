import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";
import { usePageQuery } from "@/features/page/queries/page-query";
import { useSpacePeopleEmails } from "@/features/page-restriction/use-space-people-emails";

// NOT upstream Docmost code. Kept apart from use-space-people-emails.ts so the picker never imports the page query
// (and the app entry it imports).

/** {@link useSpacePeopleEmails} for a page's space, read from the page query the Share dialog already holds. */
export function usePagePeopleEmails(
  pageId: string,
  people: ReadonlyArray<{ id: string }> | undefined,
): ReadonlyMap<string, string> {
  const remote = !isNativeAuthEnabled();
  const { data: page } = usePageQuery({ pageId: remote ? pageId : undefined });
  return useSpacePeopleEmails(page?.spaceId, people);
}

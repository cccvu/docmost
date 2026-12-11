import { notifications } from "@mantine/notifications";
import i18n from "@/i18n.ts";

/**
 * CCC (wiki-v2 #999): the notice for a table change the editor refused because the table is ragged while the collab
 * server pads it (packages/editor-ext `ccc/table/table-sequencing.ts`). One id, so repeated refusals show one notice.
 * Wired as the CustomTable `onRefused` option in extensions.ts.
 */
export const TABLE_REFUSAL_NOTICE_ID = "ccc-table-refused";
// #1020: no promised wait (a table stored ragged stays refused until someone edits inside it), and it says the change
// was not applied. The en-US catalog carries the same string as its key.
export const TABLE_REFUSAL_MESSAGE = "This table can't be changed right now, so nothing was changed. Try again later.";

export function notifyTableRefused(): void {
  notifications.show({
    id: TABLE_REFUSAL_NOTICE_ID,
    message: i18n.t(TABLE_REFUSAL_MESSAGE),
    autoClose: 6000, // wiki-v2 #1092: time to read the sentence (the timer pauses only on hover)
  });
}

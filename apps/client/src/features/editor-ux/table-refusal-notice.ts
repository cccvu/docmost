import { notifications } from "@mantine/notifications";
import i18n from "@/i18n.ts";

/**
 * CCC (wiki-v2 #999): the notice for a table change the editor refused because the table is ragged while the collab
 * server pads it (packages/editor-ext `ccc/table/table-sequencing.ts`). One id, so repeated refusals show one notice.
 * Wired as the CustomTable `onRefused` option in extensions.ts.
 */
export const TABLE_REFUSAL_NOTICE_ID = "ccc-table-refused";
export const TABLE_REFUSAL_MESSAGE = "This table is being updated — try again in a moment";

export function notifyTableRefused(): void {
  notifications.show({
    id: TABLE_REFUSAL_NOTICE_ID,
    message: i18n.t(TABLE_REFUSAL_MESSAGE),
    autoClose: 3000,
  });
}

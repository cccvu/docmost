import { IconAlertTriangle, IconCheck, IconX } from "@tabler/icons-react";
import { importErrorReason, type Translate } from "./import-error-message";

/**
 * CCC (wiki-v2 #1093): the toast that ends a page-file import (page-import-modal.tsx, seam §73). `imported` of `total`
 * files were stored; `lastError` is the last refusal. All stored keeps upstream's success toast (closes after 5 s).
 * Some refused names how many and the last reason; none stored names the last reason. Both stay open until dismissed,
 * because each carries a reason the user has to act on.
 */
export function importSummary(
  imported: number,
  total: number,
  lastError: unknown,
  translate: Translate,
) {
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const failed = total - imported;
  if (imported > 0 && failed <= 0) {
    const pageCountText =
      imported === 1 ? `1 ${t("page")}` : `${imported} ${t("pages")}`;
    return {
      color: "teal",
      title: `${t("Successfully imported")} ${pageCountText}`,
      message: t("Your import is complete."),
      icon: <IconCheck size={18} />,
      autoClose: 5000 as const,
    };
  }
  const reason = importErrorReason(lastError, t);
  if (imported > 0) {
    return {
      color: "orange",
      title: t("Imported {{imported}} of {{total}} files", { imported, total }),
      message: t("{{failed}} could not be imported. Last reason: {{reason}}.", {
        failed,
        reason,
      }),
      icon: <IconAlertTriangle size={18} />,
      autoClose: false as const,
    };
  }
  return {
    color: "red",
    title: t("Failed to import pages"),
    message: lastError
      ? t("Unable to import pages: {{reason}}.", { reason })
      : t("Unable to import pages. Please try again."),
    icon: <IconX size={18} />,
    autoClose: false as const,
  };
}

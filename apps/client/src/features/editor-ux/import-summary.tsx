import { IconAlertTriangle, IconCheck, IconX } from "@tabler/icons-react";
import { importErrorReason, type Translate } from "./import-error-message";

/** The page-file loop's failures (page-import-modal.tsx, seam §73): each failed file's name and the last error. */
export interface ImportFailures {
  readonly names: string[];
  readonly lastError: unknown;
  add(fileName: string, err: unknown): void;
}

export function importFailures(): ImportFailures {
  const failures = {
    names: [] as string[],
    lastError: undefined as unknown,
    add(fileName: string, err: unknown) {
      failures.names.push(fileName);
      failures.lastError = err;
    },
  };
  return failures;
}

/** How many failed file names the partial toast lists before "and N more". */
export const IMPORT_FAILED_NAMES_SHOWN = 3;

/**
 * CCC (wiki-v2 #1093): the toast that ends a page-file import (page-import-modal.tsx, seam §73). `imported` of `total`
 * files were stored; `failures` holds the refused files and the last refusal. All stored keeps upstream's success toast
 * (closes after 5 s). Some refused names the failed files (the first IMPORT_FAILED_NAMES_SHOWN, then how many more) and
 * the last reason; none stored names the last reason. Both stay open until dismissed, because each carries a reason
 * the user has to act on.
 */
export function importSummary(
  imported: number,
  total: number,
  failures: Pick<ImportFailures, "names" | "lastError">,
  translate: Translate,
) {
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const { lastError } = failures;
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
      message: t(
        "{{failed}} could not be imported ({{names}}). Last reason: {{reason}}.",
        { failed, names: failedNames(failures.names, t), reason },
      ),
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

function failedNames(
  names: string[],
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  const shown = names.slice(0, IMPORT_FAILED_NAMES_SHOWN).join(", ");
  const more = names.length - IMPORT_FAILED_NAMES_SHOWN;
  return more > 0 ? t("{{names}} and {{more}} more", { names: shown, more }) : shown;
}

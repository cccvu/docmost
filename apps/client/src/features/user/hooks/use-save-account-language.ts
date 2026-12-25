import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { notifications } from "@mantine/notifications";
import { updateUser } from "@/features/user/services/user-service";
import { IUser } from "@/features/user/types/user.types";
import { changeAppLanguage, preloadDateFnsLocale } from "@/lib/date-locale.ts";
import { errorStatus } from "@/features/request-errors/request-error";

/**
 * Saves the account language, then switches the app to it. `onSaved` runs only after the server confirmed the
 * save. A second call while one is saving is ignored (the select stays enabled: disabling it would blur the
 * focused input). A 504 may have applied the save, so it says so instead of "Failed to update data"; a switch
 * that fails after a good save says the language was saved.
 */
export function useSaveAccountLanguage(
  onSaved: (value: string, updatedUser: IUser) => void,
) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  const saveLanguage = async (value: string) => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      let updatedUser: IUser;
      try {
        // The locale chunk loads while the save is in flight; preloadDateFnsLocale never rejects.
        [updatedUser] = await Promise.all([
          updateUser({ locale: value }),
          preloadDateFnsLocale(value),
        ]);
      } catch (err) {
        console.log(err);
        notifications.show({
          message:
            errorStatus(err) === 504
              ? t(
                  "Couldn't confirm the language was saved. Reload the page to check.",
                )
              : t("Failed to update data"),
          color: "red",
        });
        return;
      }

      onSaved(value, updatedUser);

      try {
        // changeAppLanguage loads the date-fns locale before switching, so dates render in the new locale
        // immediately. Never call i18n.changeLanguage directly here.
        await changeAppLanguage(value);
      } catch (err) {
        console.log(err);
        notifications.show({
          message: t("Language saved. Reload the page to apply it."),
          color: "yellow",
        });
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  return { saving, saveLanguage };
}

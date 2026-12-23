import { Group, Text, Select, Loader } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useTranslation } from "react-i18next";
import { updateUser } from "../services/user-service";
import { useAtom } from "jotai";
import { userAtom } from "../atoms/current-user-atom";
import { useRef, useState } from "react";
import { changeAppLanguage, preloadDateFnsLocale } from "@/lib/date-locale.ts";

export default function AccountLanguage() {
  const { t } = useTranslation();

  return (
    <Group justify="space-between" wrap="nowrap" gap="xl">
      <div>
        <Text size="md">{t("Language")}</Text>
        <Text size="sm" c="dimmed">
          {t("Choose your preferred interface language.")}
        </Text>
      </div>
      <LanguageSwitcher />
    </Group>
  );
}

function LanguageSwitcher() {
  const { t } = useTranslation();
  const [user, setUser] = useAtom(userAtom);
  const [language, setLanguage] = useState(
    user?.locale === "en" ? "en-US" : user?.locale,
  );

  const [saving, setSaving] = useState(false);
  // Ignores a second change while one is saving. The select is not disabled: that would blur the focused input.
  const busy = useRef(false);

  const handleChange = async (value: string) => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      // The locale chunk loads while the save is in flight; preloadDateFnsLocale never rejects.
      const [updatedUser] = await Promise.all([
        updateUser({ locale: value }),
        preloadDateFnsLocale(value),
      ]);

      setLanguage(value);
      setUser(updatedUser);

      // #408: changeAppLanguage loads the date-fns locale before switching so dates render in the new locale
      // immediately (getDateFnsLocale stays synchronous). Never call i18n.changeLanguage directly here.
      await changeAppLanguage(value);
    } catch (err) {
      console.log(err);
      notifications.show({
        message: t("Failed to update data"),
        color: "red",
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  return (
    <Select
      label={t("Select language")}
      data={[
        { value: "en-US", label: "English (US)" },
        { value: "es-ES", label: "Español (Spanish)" },
        { value: "de-DE", label: "Deutsch (German)" },
        { value: "fr-FR", label: "Français (French)" },
        { value: "nl-NL", label: "Dutch (Netherlands)" },
        { value: "pt-BR", label: "Português (Brasil)" },
        { value: "it-IT", label: "Italiano (Italian)" },
        { value: "ja-JP", label: "日本語 (Japanese)" },
        { value: "ko-KR", label: "한국어 (Korean)" },
        { value: "uk-UA", label: "Українська (Ukrainian)" },
        { value: "ru-RU", label: "Русский (Russian)" },
        { value: "zh-CN", label: "中文 (简体)" },
      ]}
      value={language || "en-US"}
      onChange={handleChange}
      allowDeselect={false}
      rightSection={saving ? <Loader size="xs" /> : undefined}
      checkIconPosition="right"
    />
  );
}

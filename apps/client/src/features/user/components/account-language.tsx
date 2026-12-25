import { Group, Text, Select, Loader } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { useAtom } from "jotai";
import { userAtom } from "../atoms/current-user-atom";
import { useState } from "react";
import { useSaveAccountLanguage } from "../hooks/use-save-account-language";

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

  const { saving, saveLanguage } = useSaveAccountLanguage((value, updatedUser) => {
    setLanguage(value);
    setUser(updatedUser);
  });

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
      onChange={saveLanguage}
      allowDeselect={false}
      aria-busy={saving}
      rightSection={saving ? <Loader size="xs" role="status" aria-label={t("Saving…")} /> : undefined}
      checkIconPosition="right"
    />
  );
}

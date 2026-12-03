// wiki-v2 #987: after Mantine 9.3.2, Button, ActionIcon, Anchor, UnstyledButton, Combobox options and the other
// clickable components read `cursor: var(--mantine-cursor-type)` instead of a hard-coded `pointer`, and Mantine
// defaults that variable to `default` (the arrow). The theme sets `cursorType: "pointer"` to keep the hand cursor;
// this pins both the key and the CSS variable the app's resolver (the one main.tsx passes to MantineProvider) emits.
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, mergeMantineTheme } from "@mantine/core";
import { mantineCssResolver, theme } from "@/theme";

describe("app theme cursor (#987)", () => {
  it("sets cursorType to pointer", () => {
    expect(theme.cursorType).toBe("pointer");
  });

  it("emits --mantine-cursor-type: pointer", () => {
    const resolved = mantineCssResolver(
      mergeMantineTheme(DEFAULT_THEME, theme),
    );
    expect(resolved.variables["--mantine-cursor-type"]).toBe("pointer");
  });
});

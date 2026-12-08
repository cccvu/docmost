// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

/**
 * wiki-v2 issue 1026 (GHSA-5jr9-983r-c8x4): i18next's nesting regexp backtracked catastrophically on an unclosed `$t(`
 * inside an INTERPOLATED value (i18next >= 25.3.3, < 26.4.4). The client interpolates stored, user-controlled
 * strings (page titles in the sidebar's "Page menu for {{name}}", space and label names, `<Trans>` values), so one
 * editor could title a page `$t(` + a few dozen characters and freeze every viewer's tab. Fixed by i18next 27
 * (27.1.3 also fixes GHSA-q76c-gcvw-89x9).
 *
 * Every other client test mocks react-i18next, so this one runs the REAL i18next the client resolves, with
 * i18n.ts's interpolation options, in a child process: a regression hangs the child (a synchronous regexp cannot be
 * interrupted in-process), and the child is killed at the timeout, so the test fails instead of hanging the run.
 */
const require = createRequire(import.meta.url);
const I18NEXT = require.resolve("i18next");

const CHILD = `
const i18next = require(process.argv[1]);
const key = "Page menu for {{name}}";
const instance = i18next.createInstance();
instance
  .init({
    lng: "en-US",
    fallbackLng: "en-US",
    resources: { "en-US": { translation: { [key]: key } } },
    // i18n.ts's interpolation options.
    interpolation: { escapeValue: false },
  })
  .then(() => {
    const name = "$t(" + "a".repeat(Number(process.argv[2]));
    const started = performance.now();
    const text = instance.t(key, { name });
    process.stdout.write(JSON.stringify({ text, ms: performance.now() - started }));
  });
`;

function translateInChild(length: number) {
  return spawnSync(process.execPath, ["-e", CHILD, I18NEXT, String(length)], {
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
}

describe("i18next nesting on interpolated values (GHSA-5jr9-983r-c8x4)", () => {
  it("translates a title with an unclosed $t( quickly and verbatim", () => {
    for (const length of [40, 200, 5000]) {
      const run = translateInChild(length);
      expect(
        run.signal,
        `the child hung on a ${length}-character payload`,
      ).toBeNull();
      expect(run.status, run.stderr).toBe(0);
      const { text, ms } = JSON.parse(run.stdout) as {
        text: string;
        ms: number;
      };
      expect(text).toBe(`Page menu for $t(${"a".repeat(length)}`);
      expect(ms).toBeLessThan(250);
    }
  }, 60_000);
});

// wiki-v2 #999: the production wiring of the table sequencing. The page editor's table extension must carry the
// change-origin predicate (else it falls back to stock fixTables on every remote batch, the growth bug) and the
// refusal notice, and the collab socket must declare the capability the server gates its padding on.
//
// The barrel imports src/main.tsx (which mounts the app on #root) through the page queries; stub it so the barrel
// evaluates under jsdom without mounting anything (as collab-schema-parity.test.ts does).
import { describe, expect, it, vi } from "vitest";
import { isChangeOrigin } from "@tiptap/extension-collaboration";

vi.mock("@/main.tsx", () => ({ queryClient: {} }));
const show = vi.fn();
vi.mock("@mantine/notifications", () => ({ notifications: { show: (...a: unknown[]) => show(...a) } }));

import { mainExtensions } from "@/features/editor/extensions/extensions";
import { COLLAB_TABLES_QUERY, withCollabEpoch, withCollabTables } from "./collab-epoch";
import { notifyTableRefused, TABLE_REFUSAL_MESSAGE, TABLE_REFUSAL_NOTICE_ID } from "./table-refusal-notice";
import catalog from "../../../public/locales/en-US/translation.json";

describe("the page editor's table extension (#999)", () => {
  const table = (mainExtensions as { name: string; options: Record<string, unknown> }[]).find(
    (e) => e.name === "table",
  )!;

  it("never normalizes a change-origin (remote) batch", () => {
    expect(table.options.isRemoteTransaction).toBe(isChangeOrigin);
  });

  it("reports a refused table change with the notice", () => {
    expect(table.options.onRefused).toBe(notifyTableRefused);
  });
});

describe("the refusal notice (#999)", () => {
  it("shows one notice under one id", () => {
    notifyTableRefused();
    notifyTableRefused();
    expect(show).toHaveBeenCalledTimes(2);
    for (const [arg] of show.mock.calls) {
      expect(arg).toMatchObject({ id: TABLE_REFUSAL_NOTICE_ID, message: TABLE_REFUSAL_MESSAGE });
    }
  });

  it("stays up for 6 s (wiki-v2 #1092)", () => {
    notifyTableRefused();
    expect(show.mock.calls.at(-1)![0]).toMatchObject({ autoClose: 6000 });
  });

  // #1020: a table can stay this way until someone edits inside it (one stored ragged, or one an older tab holds), so
  // the notice promises no wait; it says the change was not applied.
  it("promises no wait, says nothing was changed, and is in the en-US catalog", () => {
    expect(TABLE_REFUSAL_MESSAGE).not.toMatch(/moment|shortly|being updated/i);
    expect(TABLE_REFUSAL_MESSAGE).toMatch(/nothing was changed/);
    expect((catalog as Record<string, string>)[TABLE_REFUSAL_MESSAGE]).toBe(TABLE_REFUSAL_MESSAGE);
  });
});

describe("the collab socket's table capability (#999)", () => {
  it("is the query parameter the server reads (cccTables=1)", () => {
    expect(COLLAB_TABLES_QUERY).toBe("cccTables");
    expect(withCollabTables("wss://wiki.example/collab")).toBe("wss://wiki.example/collab?cccTables=1");
    expect(withCollabTables("ws://h/collab?cccTables=0")).toBe("ws://h/collab?cccTables=1");
    expect(withCollabTables("/collab")).toBe("/collab?cccTables=1"); // not absolute: appended
  });

  it("composes with the epoch claim, as page-editor.tsx builds the socket url", () => {
    const url = new URL(withCollabTables(withCollabEpoch("ws://localhost:3000/collab?a=1", 4)));
    expect(url.searchParams.get("a")).toBe("1");
    expect(url.searchParams.get("cccEpoch")).toBe("4");
    expect(url.searchParams.get("cccTables")).toBe("1");
  });
});

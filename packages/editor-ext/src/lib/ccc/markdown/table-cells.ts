/**
 * CCC — every `|` in a table cell is escaped on its own. Fork-owned.
 *
 * The GFM plugin's cell writer turns a RUN of pipes into one `\|`, so `a||b` read back as `a|b`. Its rule sees each pipe
 * masked as two NULs (the width of `\|`, so cell padding is unchanged), which the output then spells back as `\|`.
 */
import type TurndownService from "turndown";

const MASK = "\u0000\u0000";

function keepPipes(rule: TurndownService.Rule): TurndownService.Rule {
  const stock = rule.replacement!;
  return {
    ...rule,
    replacement(content, node, options) {
      if (!content.includes("|") || content.includes("\u0000")) return stock.call(this, content, node, options);
      const masked = content.replaceAll("|", MASK);
      const written = stock.call(this, masked, node, options);
      // Unchanged: a table the plugin does not write as GFM, so its pipes are not cell text to escape.
      return written === masked ? content : written.replaceAll(MASK, "\\|");
    },
  };
}

/** An odd run of backslashes before a pipe: the reader splits the row there, however a code span escapes it. */
const SPLITS_ROW = /(?:^|[^\\])(?:\\\\)*\\\|/;

function inCell(node: Node): boolean {
  for (let at = node.parentNode; at; at = at.parentNode) if (at.nodeName === "TD" || at.nodeName === "TH") return true;
  return false;
}

/**
 * Inline code in a cell holding such a pipe is written as `<code>` with every ASCII punctuation mark as a character
 * reference: no pipe for the row split, nothing the inline reader acts on, and it reads back as the same code.
 */
const cellCodeRule: TurndownService.Rule = {
  filter: (node) =>
    node.nodeName === "CODE" && node.parentNode?.nodeName !== "PRE" && inCell(node) && SPLITS_ROW.test(node.textContent ?? ""),
  replacement: (_content, node) =>
    `<code>${(node.textContent ?? "").replace(/[!-/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`)}</code>`,
};

/** The GFM `tables` plugin, with its `tableCell` rule keeping every pipe and its cells' code holding them. */
export function tablesKeepingPipes(tables: TurndownService.Plugin): TurndownService.Plugin {
  return (service) => {
    const addRule = service.addRule;
    service.addRule = (key, rule) => addRule.call(service, key, key === "tableCell" ? keepPipes(rule) : rule);
    try {
      tables(service);
    } finally {
      service.addRule = addRule;
    }
    service.addRule("cccCellCode", cellCodeRule);
  };
}

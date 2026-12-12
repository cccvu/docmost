// wiki-v2 #967/#968 test fixture (a converter child process, wiki-v2 issue 1032): speaks the content-parse protocol,
// and its Markdown → HTML runs both GHSA-j95f advisory tokenizers of the @tiptap/core at `TIPTAP_CORE` (env).
'use strict';
const core = require(process.env.TIPTAP_CORE);
const block = core.createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
const inline = core.createInlineMarkdownSpec({ nodeName: 'probe', selfClosing: true }).markdownTokenizer;
process.on('disconnect', () => process.exit(0));
process.on('message', (req) => {
  block.tokenize(req.content, [], {});
  inline.tokenize(req.content, [], {});
  process.send({ id: req.id, ok: true, result: '<p>converted</p>' });
});
process.send({ ready: true, canary: { checked: true, ok: true }, nice: { checked: true, ok: true } });

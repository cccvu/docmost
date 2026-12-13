// #626 test fixture: a converter CHILD PROCESS (wiki-v2 issue 1032) that speaks
// content-parse.child.ts's protocol, with behavior chosen by the request's content, so the pool's bounds can be tested
// without loading the real parsers. Started through the real launcher (bash + ulimit + exec, an IPC channel), with
// `FIXTURE_MODE` in its env:
//   'never-ready' never posts ready; 'throw-on-load' throws while loading; 'exit-after:<ms>' exits (code 1) after <ms>
//   without posting ready (a load that fails late, wiki-v2 issue 1105); 'slow-ready:<ms>' posts ready after <ms>
//   (a replacement that takes a while to load); 'canary-fail' posts ready with a failed data-cap canary;
//   'primitive-ready' posts two messages that are not objects before its ready (wiki-v2 issue 1055); anything else
//   posts ready at once with a passing canary.
'use strict';
const mode = process.env.FIXTURE_MODE || 'normal';

if (mode === 'throw-on-load') throw new Error('fixture: failed to load');

// As the real child: it never outlives the engine.
process.on('disconnect', () => process.exit(0));

/**
 * #734: call `done` once at least `ms` have passed on the monotonic clock (`performance.now()`), the clock the pool
 * charges with. A bare setTimeout(ms) can fire about 1 ms early (libuv starts the timer from its cached, ms-truncated
 * loop time), so a 60 ms sleep could be charged 59 and fail the "charged at least <ms>" specs. The pool's own
 * clock starts before it sends the request, so ending at or after `until` makes the conversion it measures ≥ `ms`.
 */
function sleepAtLeast(ms, done) {
  const until = performance.now() + ms;
  const check = () => {
    const left = Math.ceil(until - performance.now());
    if (left > 0) setTimeout(check, left);
    else done();
  };
  setTimeout(check, ms);
}

process.on('message', (req) => {
  const reply = (r) => process.send({ id: req.id, ...r });
  // #716: a `serialize` request carries its script in `json.script` (it has no `content`); wiki-v2 issue 1032: a child op
  // carries it in `payload.script`.
  const content = String(
    req.op === 'serialize' ? req.json && req.json.script : 'payload' in req ? req.payload && req.payload.script : req.content,
  );
  // 'hang:<padding>' (#716): the same, with an input long enough to be classed large. wiki-v2 issue 1032: every death below
  // takes a ':<anything>' suffix too.
  if (content === 'hang' || content.startsWith('hang:')) for (;;); // a synchronous parse that never ends
  if (content === 'heap-limit' || content.startsWith('heap-limit:')) {
    const hoard = [];
    for (;;) hoard.push(new Array(1e6).fill(Math.random()));
  }
  // wiki-v2 issue 1032: a fatal allocation failure as V8 reports one under the data cap (classified `memory` from stderr).
  if (content === 'abort-memory' || content.startsWith('abort-memory:')) {
    process.stderr.write('\n#\n# Fatal error in , line 0\n# Check failed: (result.ptr) != nullptr.\n#\n');
    process.abort();
  }
  // wiki-v2 issue 1032: a SIGKILL the engine did not send, with no memory signature (an outside kill): `killed`.
  if (content === 'sigkill-self' || content.startsWith('sigkill-self:')) process.kill(process.pid, 'SIGKILL');
  if (content === 'exit' || content.startsWith('exit:')) process.exit(3);
  if (content === 'invalid') return reply({ ok: false, reason: 'invalid' });
  // wiki-v2 issue 1032: the op's module could not be loaded in the child
  if (content === 'unavailable') return reply({ ok: false, reason: 'unavailable' });
  if (content === 'too-complex') return reply({ ok: false, reason: 'too_complex', detail: 'nodes' });
  // wiki-v2 issue 1055: messages that are not objects, then the normal reply; and a reply with a reason the engine
  // does not know.
  if (content === 'primitive') {
    process.send(42);
    process.send(null);
    return reply({ ok: true, result: { type: 'doc', label: content }, nodes: 1 });
  }
  if (content === 'unknown-reason') return reply({ ok: false, reason: 'not-a-reason' });
  const sleep = /^sleep:(\d+)(?::(.*))?$/.exec(content);
  if (sleep) {
    const label = sleep[2] ?? '';
    const result = req.op === 'serialize' ? `serialized:${label}` : { type: 'doc', label };
    return sleepAtLeast(Number(sleep[1]), () => reply({ ok: true, result, nodes: 1 }));
  }
  if (req.op === 'markdown-to-html') {
    const html = `<p>${content}</p>`;
    // As the real child: the HTML may not be longer than the request's cap.
    if (html.length > req.maxChars) return reply({ ok: false, reason: 'too_complex', detail: 'chars' });
    return reply({ ok: true, result: html });
  }
  if ('payload' in req) return reply({ ok: true, result: `${req.op}:${content}` });
  reply({ ok: true, result: { type: 'doc', label: content }, nodes: 1 });
});

const canary = mode === 'canary-fail' ? { checked: true, ok: false, reason: 'fixture' } : { checked: true, ok: true };
const slow = /^slow-ready:(\d+)$/.exec(mode);
const exitAfter = /^exit-after:(\d+)$/.exec(mode);
if (exitAfter) setTimeout(() => process.exit(1), Number(exitAfter[1]));
if (mode === 'primitive-ready') {
  process.send(7);
  process.send(null);
}
if (slow) setTimeout(() => process.send({ ready: true, canary }), Number(slow[1]));
else if (mode !== 'never-ready' && !exitAfter) process.send({ ready: true, canary });

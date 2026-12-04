/**
 * wiki-v2 issue 1032 — test-only ops that make the converter child die in a chosen way, for the isolation specs
 * (content-parse.child-process.real.spec.ts). Fork-owned. Required by the op table (content-parse.ops.ts) only when
 * `testOpsEnabled` (NODE_ENV=test AND CCC_CONVERTER_TEST_OPS=1): never loaded in production.
 */
import type { ChildOpHandler, TEST_OP_NAMES } from './content-parse.ops';

export const TEST_OPS: Record<(typeof TEST_OP_NAMES)[number], ChildOpHandler> = {
  // V8's heap cap: an ordinary heap-limit exit, a fatal V8 error in this child only.
  'test-heap-limit': () => {
    const hoard: unknown[] = [];
    for (;;) hoard.push(new Array(1e6).fill(Math.random()));
  },
  // Native memory past the kernel data cap: an ArrayBuffer allocation the cap refuses (→ `memory`) or a fatal abort.
  'test-native-spike': () => {
    const hoard: Uint8Array[] = [];
    for (;;) {
      const chunk = new Uint8Array(64 * 1024 * 1024);
      chunk.fill(1);
      hoard.push(chunk);
    }
  },
  // A synchronous loop only the deadline's SIGKILL ends.
  'test-hang': () => {
    for (;;);
  },
  // An exit that is not about memory.
  'test-exit': () => {
    process.exit(3);
  },
};

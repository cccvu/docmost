// Synthetic Rollup bundle outputs shared by the build-tooling unit tests.
import type { BundleLike } from "./bundle-budget";

export const chunk = (
  over: Partial<Extract<BundleLike[string], { type: "chunk" }>> & {
    fileName: string;
  },
): Extract<BundleLike[string], { type: "chunk" }> => ({
  type: "chunk",
  isEntry: false,
  imports: [],
  dynamicImports: [],
  moduleIds: [],
  code: "",
  ...over,
});

export const asset = (
  fileName: string,
  source = "x",
): Extract<BundleLike[string], { type: "asset" }> => ({
  type: "asset",
  fileName,
  source,
});

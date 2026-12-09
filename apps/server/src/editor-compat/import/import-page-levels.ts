/**
 * #716 I1 — the zip import's page levels, in linear time. Fork-owned.
 *
 * `FileImportTaskService.processGenericImport` (seam §176) converts and then inserts an archive's pages level by level,
 * parents first (the inserts in one transaction, wiki-v2 #1051). Upstream computes the levels with a BFS that, for
 * every page it dequeues, scans EVERY page for its children, and dequeues with `Array.shift()`: O(N²) twice over, on
 * the main thread, before the import's first insert (20k pages ≈ 4·10⁸ steps). This is the same BFS over a children map
 * built once, with a read index: O(N).
 *
 * The output is upstream's exactly: roots (no `parentPageId`) at level 0 in map order, each page's children one level
 * below it in map order, a page whose parent is not in the archive (or that sits in a cycle) at level 0, and every
 * level's pages in map order.
 */
import type { ImportSlicer } from './import-slices';

export interface ImportLevelPage {
  id: string;
  parentPageId?: string | null;
}

export function importPageLevels<P extends ImportLevelPage>(pagesMap: Map<string, P>): Map<number, Array<[string, P]>>;
/**
 * wiki-v2 issue 1032: the same levels, computed in slices (`slicer`, import-slices.ts) with a turn of the event loop
 * between them, for the zip import's tree build on the engine's main thread.
 */
export function importPageLevels<P extends ImportLevelPage>(
  pagesMap: Map<string, P>,
  slicer: ImportSlicer,
): Promise<Map<number, Array<[string, P]>>>;
export function importPageLevels<P extends ImportLevelPage>(
  pagesMap: Map<string, P>,
  slicer?: ImportSlicer,
): Map<number, Array<[string, P]>> | Promise<Map<number, Array<[string, P]>>> {
  const steps = levelSteps(pagesMap);
  if (!slicer) {
    for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
  }
  return (async () => {
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return step.value;
      if (slicer.due()) await slicer.pause();
    }
  })();
}

/** The BFS, yielding once per page in each of its three passes and once per child link (a unit of work each). */
function* levelSteps<P extends ImportLevelPage>(pagesMap: Map<string, P>): Generator<void, Map<number, Array<[string, P]>>> {
  const children = new Map<string, Array<[string, P]>>();
  const queue: Array<{ filePath: string; level: number }> = [];
  const pageLevel = new Map<string, number>();
  for (const [filePath, page] of pagesMap) {
    if (!page.parentPageId) {
      queue.push({ filePath, level: 0 });
      pageLevel.set(filePath, 0);
    } else {
      let list = children.get(page.parentPageId);
      if (!list) children.set(page.parentPageId, (list = []));
      list.push([filePath, page]);
    }
    yield;
  }
  for (let i = 0; i < queue.length; i++) {
    const { filePath, level } = queue[i];
    const current = pagesMap.get(filePath)!;
    for (const [childPath] of children.get(current.id) ?? []) {
      if (!pageLevel.has(childPath)) {
        pageLevel.set(childPath, level + 1);
        queue.push({ filePath: childPath, level: level + 1 });
      }
      yield;
    }
    yield;
  }
  const pagesByLevel = new Map<number, Array<[string, P]>>();
  for (const [filePath, page] of pagesMap) {
    const level = pageLevel.get(filePath) || 0;
    let list = pagesByLevel.get(level);
    if (!list) pagesByLevel.set(level, (list = []));
    list.push([filePath, page]);
    yield;
  }
  return pagesByLevel;
}

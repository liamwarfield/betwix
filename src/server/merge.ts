import type { ThreeWayMergeResult } from "../shared/types";
import { buildInlineMergeDocument } from "../shared/inlineMerge";

/**
 * Perform a 3-way inline merge producing VS Code-compatible inline markers for both
 * clean incoming disk changes and overlapping conflicts, while keeping non-overlapping
 * editor edits intact.
 */
export async function threeWayMergeText(opts: {
  base: string;
  ours: string;
  theirs: string;
}): Promise<ThreeWayMergeResult> {
  return buildInlineMergeDocument(opts);
}

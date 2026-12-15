// shouldDeferLspTool, the sticky per-session defer latch for LSP tools — moved from streaming.ts.
import type { Tool } from "src/tools/Tool.js";
import {
  isLspDeferLatched,
  latchLspDefer,
} from "src/platform/bootstrap/state.js";
import { getInitializationStatus } from "src/platform/lsp/manager.js";

/**
 * Determines if an LSP tool should be deferred (tool appears with defer_loading: true)
 * because LSP initialization is not yet complete.
 *
 * Sticky per session (same pattern as the beta-header latches in streaming.ts): once a
 * tool has been SENT deferred, it keeps being sent deferred even after the
 * LSP becomes ready — flipping defer_loading true→false mid-session adds the
 * schema to the effective tools array (the API strips deferred schemas from
 * the prompt) and busts the entire cached prefix. The tool stays reachable
 * via ToolSearch. The latch clears with clearBetaHeaderLatches() on /clear
 * and /compact (cache-cold moments); an LSP that initializes before the
 * first request never latches.
 */
export function shouldDeferLspTool(tool: Tool): boolean {
  if (!("isLsp" in tool) || !tool.isLsp) {
    return false;
  }
  if (isLspDeferLatched(tool.name)) {
    return true;
  }
  const status = getInitializationStatus();
  // Defer when pending or not started
  const defer = status.status === "pending" || status.status === "not-started";
  if (defer) {
    latchLspDefer(tool.name);
  }
  return defer;
}

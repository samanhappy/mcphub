import { getSmartRoutingConfig } from '../utils/smartRouting.js';
import { normalizeCodeModeConfig, type ResolvedCodeModeConfig } from './codeMode/types.js';

// Built-in initialize instructions for $smart and $smart/<group>. Clients put
// them in the system prompt; those that defer tool loading show the model only
// tool names, so this says when to reach for the meta-tools, not how they work.

export const SMART_ROUTING_INSTRUCTION =
  "This server exposes tools from many MCP servers behind search. When you need a capability and don't know which tool provides it, call search_tools with a short description of the task, then call_tool with the exact tool name from the results and the arguments its schema asks for.";

// Only when and why: the execute_code description carries the sandbox API and
// the configured limits, so they are not repeated (or allowed to drift) here.
export const buildCodeModeInstruction = (codeMode: ResolvedCodeModeConfig): string | undefined => {
  if (!codeMode.enabled) {
    return undefined;
  }
  const readOnly = codeMode.readOnlyVariantEnabled
    ? ' Use execute_code_read instead when the task only reads data.'
    : '';
  return `Prefer execute_code over chaining search_tools and call_tool when a task needs several tool calls, feeds one result into the next, spans servers, or returns large output that only needs filtering or counting: do that work in the sandbox and return only the result. See its tool description for the sandbox API and limits.${readOnly}`;
};

/** The built-in hints for a smart routing route, or undefined when smart routing is off. */
export const getSmartRoutingInstructions = async (): Promise<string | undefined> => {
  const smartRoutingConfig = await getSmartRoutingConfig();
  if (!smartRoutingConfig.enabled) {
    return undefined;
  }
  const codeModeHint = buildCodeModeInstruction(
    normalizeCodeModeConfig(smartRoutingConfig.codeMode),
  );
  return [SMART_ROUTING_INSTRUCTION, codeModeHint].filter(Boolean).join('\n\n');
};

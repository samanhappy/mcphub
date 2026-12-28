import { apiDelete, apiPatch, apiPost, apiPut } from '../utils/fetchInterceptor';
import type {
  ServerStagingPatchPayload,
  ToolFileStagingPatchPayload,
} from '../utils/fileStaging';

export interface ToolCallRequest {
  toolName: string;
  arguments?: Record<string, any>;
}

export interface ToolCallResult {
  success: boolean;
  content?: Array<{
    type: string;
    text?: string;
    [key: string]: any;
  }>;
  error?: string;
  message?: string;
}

/**
 * Call a MCP tool via the call_tool API
 */
export const callTool = async (
  request: ToolCallRequest,
  server?: string,
  routeKey?: string,
): Promise<ToolCallResult> => {
  try {
    // Construct the URL with optional server parameter
    // URL-encode server and tool names to handle slashes in names (e.g., "com.atlassian/atlassian-mcp-server")
    const url = server
      ? `/tools/${encodeURIComponent(server)}/${encodeURIComponent(request.toolName)}`
      : '/tools/call';

    const response = await apiPost<any>(url, request.arguments, {
      headers: {
        Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`, // Add bearer auth for MCP routing
        ...(routeKey ? { 'X-MCP-Route': routeKey } : {}),
      },
    });

    if (response.success === false) {
      return {
        success: false,
        error: response.message || 'Tool call failed',
      };
    }

    const content = response?.content || [];

    return {
      // A tool reports its own failure as `isError` in a successful HTTP response.
      success: response?.isError !== true,
      // Like `mcphub call`, show the structured output when there are no content blocks.
      content:
        content.length === 0 && response?.structuredContent !== undefined
          ? [{ type: 'text', text: JSON.stringify(response.structuredContent) }]
          : content,
    };
  } catch (error) {
    console.error('Error calling tool', { toolName: request.toolName, server, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Toggle a tool's enabled state for a specific server
 */
export const toggleTool = async (
  serverName: string,
  toolName: string,
  enabled: boolean,
): Promise<{ success: boolean; error?: string }> => {
  try {
    // URL-encode server and tool names to handle slashes (e.g., "com.atlassian/atlassian-mcp-server")
    const response = await apiPost<any>(
      `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/toggle`,
      { enabled },
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      error: response.success ? undefined : response.message,
    };
  } catch (error) {
    console.error('Error toggling tool', { serverName, toolName, enabled, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Update a tool's description for a specific server
 */
export const updateToolDescription = async (
  serverName: string,
  toolName: string,
  description: string,
): Promise<{ success: boolean; error?: string }> => {
  try {
    // URL-encode server and tool names to handle slashes (e.g., "com.atlassian/atlassian-mcp-server")
    const response = await apiPut<any>(
      `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/description`,
      { description },
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      error: response.success ? undefined : response.message,
    };
  } catch (error) {
    console.error('Error updating tool description', { serverName, toolName, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Set the top-level input parameters of a tool that models do not see
 */
export const updateToolHiddenParams = async (
  serverName: string,
  toolName: string,
  hiddenParams: string[],
): Promise<{ success: boolean; error?: string; hiddenParams?: string[] }> => {
  try {
    const response = await apiPut<any>(
      `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/hidden-params`,
      { hiddenParams },
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      error: response.success ? undefined : response.message,
      hiddenParams: response.data?.hiddenParams,
    };
  } catch (error) {
    console.error('Error updating tool hidden parameters', { serverName, toolName, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Update tool-level tags for a specific tool on a server
 */
export const updateToolTags = async (
  serverName: string,
  toolName: string,
  tags: string[],
): Promise<{ success: boolean; error?: string; tags?: string[] }> => {
  try {
    const response = await apiPut<any>(
      `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/tags`,
      { tags },
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      error: response.success ? undefined : response.message,
      tags: response.data?.tags,
    };
  } catch (error) {
    console.error('Error updating tool tags', { serverName, toolName, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

export const updateToolResultCompression = async (
  serverName: string,
  toolName: string,
  disableResultCompression: boolean,
): Promise<{ success: boolean; message?: string }> =>
  apiPut<{ success: boolean; message?: string }>(
    `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/result-compression`,
    { disableResultCompression },
  );

/**
 * Reset a tool's description override for a specific server
 */
export const resetToolDescription = async (
  serverName: string,
  toolName: string,
): Promise<{ success: boolean; error?: string; description?: string }> => {
  try {
    const response = await apiDelete<any>(
      `/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/description`,
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      error: response.success ? undefined : response.message,
      description: response.data?.description,
    };
  } catch (error) {
    console.error('Error resetting tool description', { serverName, toolName, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Update server-level file staging trust declaration (PATCH /api/servers/:name/staging)
 */
export const updateServerStaging = async (
  serverName: string,
  payload: ServerStagingPatchPayload,
): Promise<{
  success: boolean;
  data?: { shared?: boolean; adapter?: 'ssh' } | null;
  error?: string;
}> => {
  try {
    const response = await apiPatch<any>(
      `/servers/${encodeURIComponent(serverName)}/staging`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      data: response.data,
      error: response.success ? undefined : response.message,
    };
  } catch (error) {
    console.error('Error updating server file staging', { serverName, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

/**
 * Update per-tool file staging configuration (PATCH /api/servers/:name/file-staging)
 */
export const updateToolFileStaging = async (
  serverName: string,
  payload: ToolFileStagingPatchPayload,
): Promise<{
  success: boolean;
  data?: {
    enabled: boolean;
    fileStaging?: { enabled: boolean; inputParams?: string[]; outputParams?: string[] };
  };
  error?: string;
}> => {
  try {
    const response = await apiPatch<any>(
      `/servers/${encodeURIComponent(serverName)}/file-staging`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${localStorage.getItem('mcphub_token')}`,
        },
      },
    );

    return {
      success: response.success,
      data: response.data,
      error: response.success ? undefined : response.message,
    };
  } catch (error) {
    console.error('Error updating tool file staging', { serverName, tool: payload.tool, error });
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
};

import type { Request, Response } from 'express';
import {
  handleListResourceTemplatesRequest,
  handleReadResourceRequest,
} from '../services/mcpService.js';
import { parseResourceTemplate, TemplateInputError } from '../utils/resourceTemplateExpansion.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { findRouteGroup } from '../utils/routeGroup.js';
import { withDashboardContentContext } from './dashboardContentContext.js';

const validName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const unavailable = (res: Response) => {
  res.status(404).json({
    success: false,
    error: 'unavailable',
    message: 'Resource template unavailable or access denied',
  });
};

// A missing or reserved group must never resolve as a direct server or the global route.
async function validGroup(group: unknown) {
  if (group === undefined) return true;
  if (!validName(group) || group === '$smart' || group.startsWith('$smart/')) return false;
  const route = await findRouteGroup(group);
  return !!route && canAccessGroupRoute(route);
}

export async function listResourceTemplates(req: Request, res: Response): Promise<void> {
  const { serverName, group } = req.query;
  try {
    if ((serverName !== undefined && !validName(serverName)) || !(await validGroup(group))) {
      res.status(400).json({ success: false, message: 'Invalid server or group' });
      return;
    }
    const result = await withDashboardContentContext(req, () =>
      handleListResourceTemplatesRequest(
        {},
        { dashboardTemplates: true, server: serverName, group: group ?? '' },
      ),
    );
    res.json({ success: true, data: result.resourceTemplates });
  } catch {
    res.status(502).json({ success: false, message: 'Could not list resource templates' });
  }
}

export async function readResourceTemplate(req: Request, res: Response): Promise<void> {
  const { serverName, uriTemplate, variables, group, uri: suppliedUri } = req.body ?? {};
  try {
    if (
      !validName(serverName) ||
      !validName(uriTemplate) ||
      suppliedUri !== undefined ||
      !(await validGroup(group))
    ) {
      throw new TemplateInputError('invalid');
    }
    // Only a server-expanded URI can enter the pinned template path.
    const uri = parseResourceTemplate(uriTemplate).expand(variables);
    const result = await withDashboardContentContext(req, () =>
      handleReadResourceRequest(
        { params: { uri } },
        { dashboardTemplates: true, server: serverName, uriTemplate, group: group ?? '' },
      ),
    );
    if (!result?.contents) return unavailable(res);
    res.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof TemplateInputError) {
      res.status(400).json({
        success: false,
        message: 'Invalid resource template or parameters',
        error: error.code,
        variable: error.variable,
      });
      return;
    }
    res.status(502).json({ success: false, message: 'Upstream could not read the resource' });
  }
}

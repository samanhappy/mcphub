import { TASKS_EXTENSION } from '../clients/taskWire.js';
import { z } from 'zod';
import type {
  ServerInfo,
  UpstreamCapabilitySummary,
  UpstreamSkillSummary,
} from '../types/index.js';
import { hasMcpAppsCapability } from '../utils/mcpApps.js';
import { isThisMcpHubInstance } from '../utils/mcpHubIdentity.js';
import { allowsSkillsProxy } from '../utils/mcpProtocol.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { logger } from '../utils/logger.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import { requiresRequestCredentials } from './requestScopedRuntime.js';
import { SKILLS_EXTENSION_ID } from './mcpSkills.js';
import { EVENTS_EXTENSION_ID, readUpstreamEventCatalog } from './mcpEventsService.js';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const extensionValue = (capabilities: unknown, id: string): unknown =>
  asRecord(asRecord(capabilities)?.extensions)?.[id];

const declaresEventsExtension = (capabilities: unknown): boolean =>
  Object.prototype.hasOwnProperty.call(
    asRecord(asRecord(capabilities)?.extensions) ?? {},
    EVENTS_EXTENSION_ID,
  );

export const summarizeUpstreamCapabilities = (
  capabilities: unknown,
): UpstreamCapabilitySummary | undefined => {
  const summary: UpstreamCapabilitySummary = {};
  const skills = extensionValue(capabilities, SKILLS_EXTENSION_ID);
  if (skills && typeof skills === 'object') summary.skills = true;
  if (declaresEventsExtension(capabilities)) summary.events = true;
  if (asRecord(extensionValue(capabilities, TASKS_EXTENSION))) summary.tasks = true;
  if (hasMcpAppsCapability(capabilities)) summary.apps = true;
  return summary.skills || summary.events || summary.tasks || summary.apps ? summary : undefined;
};

const skillPage = z.object({
  skills: z.array(
    z.looseObject({
      uri: z.string().min(1),
      frontmatter: z.looseObject({ name: z.string(), description: z.string().optional() }),
    }),
  ),
  nextCursor: z.string().optional(),
});
const maxCatalogPages = 8;
const maxCatalogEntries = 200;

// Display-only catalogs mirror the pass-through eligibility rules: a catalog
// the hub would never serve on this server's direct route is not previewed.
const canDisplayUpstreamCatalogs = (info: ServerInfo): boolean => {
  const { client, config } = info;
  return Boolean(
    client &&
      config &&
      info.status === 'connected' &&
      client.getProtocolEra?.() === 'modern' &&
      !isThisMcpHubInstance(client.getServerCapabilities?.()) &&
      !config.passthroughHeaders?.length &&
      !config.perSessionClient &&
      !requiresRequestCredentials(config),
  );
};

export const refreshUpstreamCapabilityCatalogs = async (info: ServerInfo): Promise<void> => {
  if (!canDisplayUpstreamCatalogs(info)) {
    info.upstreamSkills = undefined;
    info.upstreamEvents = undefined;
    return;
  }
  const client = info.client!;
  const config = info.config!;
  const capabilities = client.getServerCapabilities?.();
  const current = () => info.client === client && info.status === 'connected';

  const skills = extensionValue(capabilities, SKILLS_EXTENSION_ID);
  if (
    allowsSkillsProxy(config) &&
    asRecord(capabilities)?.resources &&
    skills &&
    typeof skills === 'object'
  ) {
    try {
      const entries: UpstreamSkillSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < maxCatalogPages && entries.length < maxCatalogEntries; page += 1) {
        const result = await client.request(
          { method: 'skills/list', params: cursor ? { cursor } : {} },
          skillPage,
        );
        for (const entry of result.skills) {
          entries.push({
            uri: entry.uri,
            name: entry.frontmatter.name,
            ...(entry.frontmatter.description
              ? { description: entry.frontmatter.description }
              : {}),
          });
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      if (current()) info.upstreamSkills = entries.slice(0, maxCatalogEntries);
    } catch (error) {
      logger.debug('Failed to list upstream skills for display', {
        serverName: info.name,
        error: summarizeErrorForLogging(error),
      });
    }
  } else if (current()) {
    info.upstreamSkills = undefined;
  }

  if (declaresEventsExtension(capabilities) && !hasPersonalAuthentication(config)) {
    try {
      const events = await readUpstreamEventCatalog(client);
      if (current()) info.upstreamEvents = events.slice(0, maxCatalogEntries);
    } catch (error) {
      logger.debug('Failed to list upstream events for display', {
        serverName: info.name,
        error: summarizeErrorForLogging(error),
      });
    }
  } else if (current()) {
    info.upstreamEvents = undefined;
  }
};

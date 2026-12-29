import fs from 'fs';
import path from 'path';
import { MarketServer } from '../types/index.js';
import { getConfigFilePath } from '../utils/path.js';
import { logger } from '../utils/logger.js';

// Get path to the servers.json file
export const getServersJsonPath = (): string => {
  return getConfigFilePath('servers.json', 'Servers');
};

const loadServersFromDirectory = (serversDir: string): Record<string, MarketServer> => {
  const files = fs
    .readdirSync(serversDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const serversObj: Record<string, MarketServer> = {};
  for (const filename of files) {
    const key = filename.slice(0, -'.json'.length);
    const raw = fs.readFileSync(path.join(serversDir, filename), 'utf8');
    serversObj[key] = JSON.parse(raw) as MarketServer;
  }
  return serversObj;
};

// Load all market servers from servers.json (falling back to servers/*.json in dev/test)
export const getMarketServers = (): Record<string, MarketServer> => {
  try {
    const serversJsonPath = getServersJsonPath();
    let serversObj: Record<string, MarketServer>;
    if (fs.existsSync(serversJsonPath)) {
      const data = fs.readFileSync(serversJsonPath, 'utf8');
      serversObj = JSON.parse(data) as Record<string, MarketServer>;
    } else {
      const serversDir = path.join(path.dirname(serversJsonPath), 'servers');
      if (!fs.existsSync(serversDir)) {
        throw new Error(`Neither ${serversJsonPath} nor ${serversDir} exists`);
      }
      serversObj = loadServersFromDirectory(serversDir);
    }

    // use key as name field
    Object.entries(serversObj).forEach(([key, server]) => {
      server.name = key;
    });

    const sortedEntries = Object.entries(serversObj).sort(([, serverA], [, serverB]) => {
      if (serverA.is_official && !serverB.is_official) return -1;
      if (!serverA.is_official && serverB.is_official) return 1;
      return 0;
    });

    return Object.fromEntries(sortedEntries);
  } catch (error) {
    logger.error('Failed to load servers from servers.json:', error);
    return {};
  }
};

// Get a specific market server by name
export const getMarketServerByName = (name: string): MarketServer | null => {
  const servers = getMarketServers();
  return servers[name] || null;
};

// Get all categories from market servers
export const getMarketCategories = (): string[] => {
  const servers = getMarketServers();
  const categories = new Set<string>();

  Object.values(servers).forEach((server) => {
    server.categories?.forEach((category) => {
      categories.add(category);
    });
  });

  return Array.from(categories).sort();
};

// Get all tags from market servers
export const getMarketTags = (): string[] => {
  const servers = getMarketServers();
  const tags = new Set<string>();

  Object.values(servers).forEach((server) => {
    server.tags?.forEach((tag) => {
      tags.add(tag);
    });
  });

  return Array.from(tags).sort();
};

// Search market servers by query
export const searchMarketServers = (query: string): MarketServer[] => {
  const servers = getMarketServers();
  const searchTerms = query
    .toLowerCase()
    .split(' ')
    .filter((term) => term.length > 0);

  if (searchTerms.length === 0) {
    return Object.values(servers);
  }

  return Object.values(servers).filter((server) => {
    // Search in name, display_name, description, categories, and tags
    const searchableText = [
      server.name,
      server.display_name,
      server.description,
      ...(server.categories || []),
      ...(server.tags || []),
    ]
      .join(' ')
      .toLowerCase();

    return searchTerms.some((term) => searchableText.includes(term));
  });
};

// Filter market servers by category
export const filterMarketServersByCategory = (category: string): MarketServer[] => {
  const servers = getMarketServers();

  if (!category) {
    return Object.values(servers);
  }

  return Object.values(servers).filter((server) => {
    return server.categories?.includes(category);
  });
};

// Filter market servers by tag
export const filterMarketServersByTag = (tag: string): MarketServer[] => {
  const servers = getMarketServers();

  if (!tag) {
    return Object.values(servers);
  }

  return Object.values(servers).filter((server) => {
    return server.tags?.includes(tag);
  });
};

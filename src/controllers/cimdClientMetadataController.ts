import { Request, Response } from 'express';
import { getSystemConfigDao } from '../dao/index.js';
import { buildCimdClientMetadataDocument } from '../utils/cimdClientMetadata.js';
import { getDefaultInstallBaseUrl } from '../utils/installBaseUrl.js';
import { getPublicInstallBaseUrl } from '../utils/protectedResource.js';
import { logger } from '../utils/logger.js';

/**
 * Publishes the Client ID Metadata Document that MCPHub presents to upstream
 * authorization servers as its `client_id`
 * (draft-ietf-oauth-client-id-metadata-document, SEP-991).
 *
 * Unauthenticated by necessity: the authorization server dereferences the URL
 * server-to-server while identifying the client, before any user is involved.
 * The document describes the hub and its own callback, never a configured
 * server, so it discloses nothing that is not already public.
 */
export const getCimdClientMetadata = async (req: Request, res: Response): Promise<void> => {
  try {
    const systemConfig = await getSystemConfigDao().get();
    // Falls back to the requested origin so `client_id` matches the URL the
    // document was actually fetched from when no base URL is configured.
    const baseUrl = getPublicInstallBaseUrl(req, systemConfig) ?? getDefaultInstallBaseUrl();
    const document = buildCimdClientMetadataDocument(baseUrl);

    if (!document) {
      res.status(404).json({ error: 'Client metadata document unavailable' });
      return;
    }

    res.json(document);
  } catch (error) {
    logger.error('Client ID metadata document error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};

export type UpstreamResourceTemplate = Awaited<
  ReturnType<import('@modelcontextprotocol/client').Client['listResourceTemplates']>
>['resourceTemplates'][number];

export type DashboardResourceTemplate = UpstreamResourceTemplate & { serverName: string };

export interface ResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

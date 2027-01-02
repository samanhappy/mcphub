import { OAuthApproval } from './OAuthApproval.js';
import { Passkey } from './Passkey.js';
import { UserTotp } from './UserTotp.js';
import { ExternalIdentity } from './ExternalIdentity.js';
import { CapabilitySnapshot } from './CapabilitySnapshot.js';
import { OAuthState } from './OAuthState.js';
import { CredentialBindingImport } from './CredentialBindingImport.js';
import { CredentialBinding } from './CredentialBinding.js';
import { VectorEmbedding } from './VectorEmbedding.js';
import User from './User.js';
import UserGroup from './UserGroup.js';
import UserGroupMembership from './UserGroupMembership.js';
import Server from './Server.js';
import Group from './Group.js';
import SystemConfig from './SystemConfig.js';
import UserConfig from './UserConfig.js';
import OAuthClient from './OAuthClient.js';
import OAuthToken from './OAuthToken.js';
import BearerKey from './BearerKey.js';
import BearerKeyUsage from './BearerKeyUsage.js';
import Activity from './Activity.js';
import AuditEvent from './AuditEvent.js';
import BuiltinPrompt from './BuiltinPrompt.js';
import BuiltinResource from './BuiltinResource.js';
import { FileStagingRefEntity } from './FileStagingRef.js';
import { FileStagingTokenEntity } from './FileStagingToken.js';
import { BrandingAsset } from './BrandingAsset.js';

// Export all entities
export default [
  OAuthApproval,
  Passkey,
  UserTotp,
  ExternalIdentity,
  OAuthState,
  CapabilitySnapshot,
  CredentialBinding,
  CredentialBindingImport,
  VectorEmbedding,
  User,
  UserGroup,
  UserGroupMembership,
  Server,
  Group,
  SystemConfig,
  UserConfig,
  OAuthClient,
  OAuthToken,
  BearerKey,
  BearerKeyUsage,
  Activity,
  AuditEvent,
  BuiltinPrompt,
  BuiltinResource,
  FileStagingRefEntity,
  FileStagingTokenEntity,
  BrandingAsset,
];

// Export individual entities for direct use
export {
  OAuthApproval,
  Passkey,
  UserTotp,
  ExternalIdentity,
  OAuthState,
  CapabilitySnapshot,
  CredentialBinding,
  CredentialBindingImport,
  VectorEmbedding,
  User,
  UserGroup,
  UserGroupMembership,
  Server,
  Group,
  SystemConfig,
  UserConfig,
  OAuthClient,
  OAuthToken,
  BearerKey,
  BearerKeyUsage,
  Activity,
  AuditEvent,
  BuiltinPrompt,
  BuiltinResource,
  FileStagingRefEntity,
  FileStagingTokenEntity,
  BrandingAsset,
};

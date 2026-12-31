// What the app needs before it can run on Azure: registry, attachment storage, two key vaults, Redis, log workspace, Container
// Apps environment and identities. Deployed by scripts/azure-deploy.sh. See docs/knowledge/azure-deployment.md.

@maxLength(20)
param serviceName string
param location string = resourceGroup().location
@minValue(30)
@maxValue(730)
param logRetentionDays int = 90
@description('Storage for write-once copies of the audit log. Turning it off again does not delete it.')
param auditLog bool = false
@description('Azure Managed Redis for the rate limits. false when REDIS_URL names another Redis; azure-deploy.sh then deletes it.')
param managedRedis bool

// Registry, storage and vault names are unique across all of Azure.
var unique = uniqueString(resourceGroup().id, serviceName)
// scripts/azure-teardown.sh deletes exactly the resources with this tag.
var tags = { generatorApp: serviceName }

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: 'cr${unique}'
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

// Holds user files, so it has no tag: the teardown keeps it.
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'st${unique}'
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
  resource blobs 'blobServices' = {
    name: 'default'
    resource attachments 'containers' = {
      name: 'attachments'
      properties: { publicAccess: 'None' }
    }
  }
}

// Copies of the audit log. An account of its own: immutability per blob needs versioning, a setting of the whole account,
// and with it deleted attachments would live on as old versions. No tag: the teardown keeps it.
resource auditStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = if (auditLog) {
  name: 'staudit${unique}'
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
  resource blobs 'blobServices' = {
    name: 'default'
    properties: { isVersioningEnabled: true }
    resource copies 'containers' = {
      name: 'audit-log'
      // Allows a retention date on each blob; the app sets it when it writes one (lib/audit-log-integrity/storage-azure.ts).
      properties: { publicAccess: 'None', immutableStorageWithVersioning: { enabled: true } }
    }
  }
}

// Two vaults, so that the app's identity cannot read the database owner's password.
resource vaults 'Microsoft.KeyVault/vaults@2023-07-01' = [for kind in ['app', 'job']: {
  name: 'kv-${kind}-${unique}'
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    softDeleteRetentionInDays: 7
  }
}]

// Rate-limit counters only, so the smallest size without a replica: while it is unavailable, each container counts on its own.
// Reached over the public endpoint, because the Container Apps environment has no network of its own: TLS and access key.
resource redis 'Microsoft.Cache/redisEnterprise@2025-04-01' = if (managedRedis) {
  name: 'redis-${unique}'
  location: location
  tags: tags
  sku: { name: 'Balanced_B0' }
  properties: {
    minimumTlsVersion: '1.2'
    highAvailability: 'Disabled'
  }
  resource database 'databases' = {
    name: 'default'
    properties: {
      clientProtocol: 'Encrypted'
      port: 10000
      // One endpoint for a client that does not know Redis Cluster.
      clusteringPolicy: 'EnterpriseCluster'
      evictionPolicy: 'VolatileLRU'
      accessKeysAuthentication: 'Enabled'
    }
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${serviceName}-logs'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: logRetentionDays
  }
}

resource environment 'Microsoft.App/managedEnvironments@2025-07-01' = {
  name: '${serviceName}-env'
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
  }
}

resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for kind in ['app', 'jobs']: {
  name: '${serviceName}-${kind}'
  location: location
  tags: tags
}]

module roles 'roles.bicep' = {
  name: '${serviceName}-roles'
  params: {
    registryName: registry.name
    appVaultName: vaults[0].name
    jobVaultName: vaults[1].name
    storageName: storage.name
    auditLog: auditLog
    auditStorageName: 'staudit${unique}'
    appPrincipalId: identities[0].properties.principalId
    jobsPrincipalId: identities[1].properties.principalId
  }
  dependsOn: [storage::blobs::attachments, auditStorage::blobs::copies]
}

// migrate.bicep and service.bicep take these as the parameter `foundation`.
output registryName string = registry.name
output registryServer string = registry.properties.loginServer
output blobEndpoint string = storage.properties.primaryEndpoints.blob
output storageName string = storage.name
output attachmentContainer string = storage::blobs::attachments.name
output auditStorageName string = auditLog ? auditStorage.name : ''
output auditBlobEndpoint string = auditLog ? auditStorage!.properties.primaryEndpoints.blob : ''
output appVaultName string = vaults[0].name
output jobVaultName string = vaults[1].name
output redisId string = managedRedis ? redis.id : ''
output redisHost string = managedRedis ? redis!.properties.hostName : ''
output environmentId string = environment.id
output appDomain string = environment.properties.defaultDomain
output appIdentityId string = identities[0].id
output appIdentityClientId string = identities[0].properties.clientId
output jobsIdentityId string = identities[1].id

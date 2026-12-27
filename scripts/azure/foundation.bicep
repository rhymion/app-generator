// What the app needs before it can run on Azure: registry, attachment storage, two key vaults, log workspace, Container
// Apps environment and identities. Deployed by scripts/azure-deploy.sh. See docs/knowledge/azure-deployment.md.

@maxLength(20)
param serviceName string
param location string = resourceGroup().location
@minValue(30)
@maxValue(730)
param logRetentionDays int = 90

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
    appPrincipalId: identities[0].properties.principalId
    jobsPrincipalId: identities[1].properties.principalId
  }
  dependsOn: [storage::blobs::attachments]
}

// migrate.bicep and service.bicep take these as the parameter `foundation`.
output registryName string = registry.name
output registryServer string = registry.properties.loginServer
output blobEndpoint string = storage.properties.primaryEndpoints.blob
output storageName string = storage.name
output attachmentContainer string = storage::blobs::attachments.name
output appVaultName string = vaults[0].name
output jobVaultName string = vaults[1].name
output environmentId string = environment.id
output appDomain string = environment.properties.defaultDomain
output appIdentityId string = identities[0].id
output appIdentityClientId string = identities[0].properties.clientId
output jobsIdentityId string = identities[1].id

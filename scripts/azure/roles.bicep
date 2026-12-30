// Role assignments of the two identities. A module of its own, because the name of an assignment must contain the
// principal id (an identity created again gets a new one), and only a module's parameters may be used in a name.

param registryName string
param appVaultName string
param jobVaultName string
param storageName string
@description('Whether the account of the audit-log copies exists. Its name is always given: Azure also evaluates the names of resources that a condition leaves out.')
param auditLog bool
param auditStorageName string
param appPrincipalId string
param jobsPrincipalId string

var acrPull = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
var keyVaultSecretsUser = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
var storageBlobDataContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource appVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: appVaultName
}
resource jobVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: jobVaultName
}
resource attachments 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = {
  name: '${storageName}/default/attachments'
}

resource auditCopies 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = if (auditLog) {
  name: '${auditStorageName}/default/audit-log'
}

resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for id in [appPrincipalId, jobsPrincipalId]: {
  name: guid(registry.id, id, acrPull)
  scope: registry
  properties: { principalId: id, principalType: 'ServicePrincipal', roleDefinitionId: acrPull }
}]

resource readAppVault 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for id in [appPrincipalId, jobsPrincipalId]: {
  name: guid(appVault.id, id, keyVaultSecretsUser)
  scope: appVault
  properties: { principalId: id, principalType: 'ServicePrincipal', roleDefinitionId: keyVaultSecretsUser }
}]

// Not the app: this vault holds the database owner's password.
resource readJobVault 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(jobVault.id, jobsPrincipalId, keyVaultSecretsUser)
  scope: jobVault
  properties: { principalId: jobsPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: keyVaultSecretsUser }
}

resource useAttachments 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(attachments.id, appPrincipalId, storageBlobDataContributor)
  scope: attachments
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: storageBlobDataContributor }
}

// The copies of the audit log (Issue #1599). An upload with a retention needs immutableStorage/runAsSuperUser, which Storage
// Blob Data Contributor lacks. Storage Blob Data Owner has it, but may delete too. This role can neither overwrite nor delete
// a copy. It can shorten or remove an unlocked retention, but only extend a locked one.
resource auditCopyWriter 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (auditLog) {
  name: guid(auditCopies.id, 'audit-copy-writer')
  properties: {
    // Unique in the tenant, because the name of a storage account is unique in all of Azure.
    roleName: 'Audit-log copy writer (${auditStorageName})'
    description: 'Read copies of the audit log and create new ones with a retention.'
    type: 'CustomRole'
    assignableScopes: [resourceGroup().id]
    permissions: [
      {
        dataActions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/immutableStorage/runAsSuperUser/action'
        ]
      }
    ]
  }
}

// The app's identity, because the task job writes the copies with it.
resource writeAuditCopies 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (auditLog) {
  name: guid(auditCopies.id, appPrincipalId, auditCopyWriter.id)
  scope: auditCopies
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: auditCopyWriter.id }
}

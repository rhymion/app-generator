// The job that migrates the database (npm run db:deploy), also used for seeding. A deployment of its own, because it must
// run on the new image before the app is updated. Deployed by scripts/azure-deploy.sh.

param serviceName string
param location string = resourceGroup().location
@description('Outputs of foundation.bicep.')
param foundation object
param image string
param appRoleInUse bool
param timeoutSeconds int
@description('Variables of the job. Only the names are visible in the deployment history.')
param secretNames string[]
@secure()
param secretValues object

var secretEnv = [for name in secretNames: { name: name, secretRef: toLower(replace(name, '_', '-')) }]

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: foundation.jobVaultName
}

resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [for name in secretNames: {
  parent: vault
  name: toLower(replace(name, '_', '-'))
  properties: { value: secretValues[name] }
}]

resource job 'Microsoft.App/jobs@2025-07-01' = {
  name: '${serviceName}-migrate'
  location: location
  tags: { generatorApp: serviceName }
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${foundation.jobsIdentityId}': {} } }
  properties: {
    environmentId: foundation.environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Manual'
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: timeoutSeconds
      // A failed migration is looked at, not repeated.
      replicaRetryLimit: 0
      registries: [{ server: foundation.registryServer, identity: foundation.jobsIdentityId }]
      // For the platform (image, secrets) only: code in the container cannot use it.
      identitySettings: [{ identity: foundation.jobsIdentityId, lifecycle: 'None' }]
      // With the version, so that a run never gets a value the platform still has cached.
      secrets: [for (name, i) in secretNames: {
        name: toLower(replace(name, '_', '-'))
        keyVaultUrl: secrets[i].properties.secretUriWithVersion
        identity: foundation.jobsIdentityId
      }]
    }
    template: {
      containers: [
        {
          name: 'migrate'
          image: image
          command: ['npm', 'run', 'db:deploy']
          resources: { cpu: json('1.0'), memory: '2Gi' }
          env: concat(secretEnv, [
            { name: 'DEPLOY_PLATFORM', value: 'azure' }
            { name: 'APP_ROLE_IN_USE', value: appRoleInUse ? 'true' : 'false' }
          ])
        }
      ]
    }
  }
}

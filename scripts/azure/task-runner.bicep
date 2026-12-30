// The job that runs the scheduled tasks (npm run task:run-all). Part of service.bicep.

param serviceName string
param location string
param foundation object
param image string
param schedule string
param timeoutSeconds int
param plainEnv array
param appSecrets { variable: string, uri: string }[]
param directUrlSecretUri string

// The owner's direct connection instead of the app's, as for the Cloud Run task runner.
var secrets = concat(
  filter(appSecrets, s => s.variable != 'DATABASE_URL'),
  [{ variable: 'DATABASE_URL', uri: directUrlSecretUri }]
)

resource job 'Microsoft.App/jobs@2025-07-01' = {
  name: '${serviceName}-tasks'
  location: location
  tags: { generatorApp: serviceName }
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${foundation.jobsIdentityId}': {}, '${foundation.appIdentityId}': {} }
  }
  properties: {
    environmentId: foundation.environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: schedule, parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: timeoutSeconds
      replicaRetryLimit: 0
      registries: [{ server: foundation.registryServer, identity: foundation.jobsIdentityId }]
      // The tasks may use attachments as the app does, but not the identity that reads the owner's password.
      identitySettings: [
        { identity: foundation.jobsIdentityId, lifecycle: 'None' }
        { identity: foundation.appIdentityId, lifecycle: 'Main' }
      ]
      secrets: map(secrets, s => {
        name: toLower(replace(s.variable, '_', '-'))
        keyVaultUrl: s.uri
        identity: foundation.jobsIdentityId
      })
    }
    template: {
      containers: [
        {
          name: 'task-runner'
          image: image
          command: ['npm', 'run', 'task:run-all']
          resources: { cpu: json('1.0'), memory: '2Gi' }
          env: concat(plainEnv, map(secrets, s => { name: s.variable, secretRef: toLower(replace(s.variable, '_', '-')) }))
        }
      ]
    }
  }
}

// The app on Container Apps and, optionally, the job that runs its scheduled tasks. Deployed by scripts/azure-deploy.sh
// after the migration succeeded.

param serviceName string
param location string = resourceGroup().location
@description('Outputs of foundation.bicep.')
param foundation object
param serviceImage string
param jobImage string
@description('The app\'s own https:// address. Empty means the address Azure assigns.')
param appUrl string = ''
@description('Domains bound outside this template. Leaving them out would unbind them.')
param customDomains array = []
param cpu string = '1.0'
param memory string = '2Gi'
param minReplicas int = 0
param maxReplicas int = 10
@description('When to run the scheduled tasks: a cron expression with five fields, in UTC. Empty means never.')
param taskSchedule string = ''
param taskTimeoutSeconds int = 3600
@description('Days each copy of the audit log is kept. 0 means no copies.')
@minValue(0)
@maxValue(3650)
param auditLogRetentionDays int = 0
@allowed(['unlocked', 'locked'])
param auditLogRetentionMode string = 'unlocked'
@description('Variables of the app. Only the names are visible in the deployment history.')
param secretNames string[]
@secure()
param secretValues object

var url = empty(appUrl) ? 'https://${serviceName}.${foundation.appDomain}' : appUrl
var secretEnv = [for name in secretNames: { name: name, secretRef: toLower(replace(name, '_', '-')) }]
var auditLogEnv = auditLogRetentionDays == 0 ? [] : [
  { name: 'AUDIT_LOG_AZURE_CONTAINER', value: 'audit-log' }
  { name: 'AUDIT_LOG_AZURE_ACCOUNT_URL', value: foundation.auditBlobEndpoint }
  { name: 'AUDIT_LOG_AZURE_RETENTION_DAYS', value: string(auditLogRetentionDays) }
  { name: 'AUDIT_LOG_AZURE_RETENTION_MODE', value: auditLogRetentionMode }
]
// Of the app and of the task job.
var plainEnv = concat(auditLogEnv, [
  { name: 'DEPLOY_PLATFORM', value: 'azure' }
  { name: 'AUTH_URL', value: url }
  { name: 'ATTACHMENT_AZURE_ACCOUNT_URL', value: foundation.blobEndpoint }
  { name: 'ATTACHMENT_AZURE_CONTAINER', value: foundation.attachmentContainer }
  // Which of the attached identities the Azure SDK uses.
  { name: 'AZURE_CLIENT_ID', value: foundation.appIdentityClientId }
])
// `/` redirects to a locale, so it is no health check.
// The repeated checks use a path that renders nothing.
var probe = { path: '/api/auth/csrf', port: 3000 }
// Renders a page before the first visitor comes, because the first render is slow (Issue #1587). Needs no session.
var startupProbe = { path: '/ja/login', port: 3000 }

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: foundation.appVaultName
}

resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [for name in secretNames: {
  parent: vault
  name: toLower(replace(name, '_', '-'))
  properties: { value: secretValues[name] }
}]

resource app 'Microsoft.App/containerApps@2025-07-01' = {
  name: serviceName
  location: location
  tags: { generatorApp: serviceName }
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${foundation.appIdentityId}': {} } }
  properties: {
    environmentId: foundation.environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      // The old revision serves until the new one is ready.
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        allowInsecure: false
        targetPort: 3000
        customDomains: customDomains
      }
      registries: [{ server: foundation.registryServer, identity: foundation.appIdentityId }]
      // With the version: a new value then always makes a new revision.
      secrets: [for (name, i) in secretNames: {
        name: toLower(replace(name, '_', '-'))
        keyVaultUrl: secrets[i].properties.secretUriWithVersion
        identity: foundation.appIdentityId
      }]
    }
    template: {
      containers: [
        {
          name: 'app'
          image: serviceImage
          resources: { cpu: json(cpu), memory: memory }
          env: concat(secretEnv, plainEnv, [
            // server.js listens on HOSTNAME, which the platform may set to the replica's own name.
            { name: 'HOSTNAME', value: '0.0.0.0' }
            { name: 'AUTH_TRUST_HOST', value: 'true' }
          ])
          probes: [
            { type: 'Startup', httpGet: startupProbe, initialDelaySeconds: 4, periodSeconds: 15, timeoutSeconds: 15, failureThreshold: 8 }
            { type: 'Readiness', httpGet: probe, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 3 }
            { type: 'Liveness', httpGet: probe, periodSeconds: 30, timeoutSeconds: 5, failureThreshold: 3 }
          ]
        }
      ]
      scale: {
        minReplicas: minReplicas
        maxReplicas: maxReplicas
        rules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
      }
    }
  }
}

resource jobVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: foundation.jobVaultName
  resource directUrl 'secrets' existing = {
    name: 'direct-url'
  }
}

module taskRunner 'task-runner.bicep' = if (!empty(taskSchedule)) {
  name: '${serviceName}-tasks'
  params: {
    serviceName: serviceName
    location: location
    foundation: foundation
    image: jobImage
    schedule: taskSchedule
    timeoutSeconds: taskTimeoutSeconds
    plainEnv: plainEnv
    appSecrets: [for (name, i) in secretNames: { variable: name, uri: secrets[i].properties.secretUriWithVersion }]
    directUrlSecretUri: jobVault::directUrl.properties.secretUriWithVersion
  }
}

output url string = url

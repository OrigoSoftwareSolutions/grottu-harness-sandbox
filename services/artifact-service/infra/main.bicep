// Artifact service for one organisation, in that organisation's own Azure subscription.
//
//   Storage account (no shared keys, no public access, soft delete + versioning)
//   └─ private container "artifacts"
//   App Service (Linux, Node 20) running src/server.js with a system-assigned identity
//   └─ Storage Blob Data Contributor on that container only
//
// Deploy:
//   az group create -n rg-grotta-artifacts -l swedencentral
//   az deployment group create -g rg-grotta-artifacts -f infra/main.bicep \
//     -p name=<short-unique-name> apiClientId=<API app registration client id>
//   (cd .. && zip -r /tmp/artifact-service.zip src package.json) && \
//   az webapp deploy -g rg-grotta-artifacts -n <webAppName output> --src-path /tmp/artifact-service.zip --type zip

@description('Short lowercase name used to derive resource names (3-11 letters/digits).')
@minLength(3)
@maxLength(11)
param name string

@description('Client id of the "Grótta Artifacts API" app registration (from setup-entra.sh).')
param apiClientId string

@description('Entra tenant the service accepts tokens from. Defaults to this subscription\'s tenant.')
param tenantId string = tenant().tenantId

param location string = resourceGroup().location

@description('App Service plan SKU. B1 is enough for most organisations.')
param skuName string = 'B1'

@description('Optional: CIDR ranges allowed to reach the service (e.g. office and VPN egress). Empty = reachable from anywhere; Entra SSO still guards every request.')
param allowedIpRanges array = []

var suffix = uniqueString(resourceGroup().id, name)
var storageName = toLower(take('${name}art${suffix}', 24))
var containerName = 'artifacts'
var blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe' // Storage Blob Data Contributor

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_ZRS' }
  kind: 'StorageV2'
  properties: {
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    defaultToOAuthAuthentication: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: { enabled: true, days: 30 }
    containerDeleteRetentionPolicy: { enabled: true, days: 30 }
  }
}

resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: containerName
  properties: { publicAccess: 'None' }
}

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'plan-${name}-${suffix}'
  location: location
  sku: { name: skuName }
  kind: 'linux'
  properties: { reserved: true }
}

resource site 'Microsoft.Web/sites@2023-12-01' = {
  name: 'app-${name}-${suffix}'
  location: location
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|20-lts'
      appCommandLine: 'node src/server.js'
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
      ipSecurityRestrictionsDefaultAction: empty(allowedIpRanges) ? 'Allow' : 'Deny'
      ipSecurityRestrictions: [for (cidr, i) in allowedIpRanges: {
        ipAddress: cidr
        action: 'Allow'
        priority: 100 + i
        name: 'allow-${i}'
      }]
      appSettings: [
        { name: 'ENTRA_TENANT_ID', value: tenantId }
        { name: 'ENTRA_API_CLIENT_ID', value: apiClientId }
        { name: 'AZURE_STORAGE_ACCOUNT', value: storage.name }
        { name: 'AZURE_STORAGE_CONTAINER', value: containerName }
        // App Service's front end terminates TLS and forwards to the app's port.
        { name: 'BIND', value: '0.0.0.0' }
        { name: 'PORT', value: '8080' }
        { name: 'WEBSITES_PORT', value: '8080' }
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
      ]
    }
  }
}

resource blobAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(container.id, site.id, blobContributor)
  scope: container
  properties: {
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor)
  }
}

output webAppName string = site.name
output serviceUrl string = 'https://${site.properties.defaultHostName}'
output storageAccount string = storage.name

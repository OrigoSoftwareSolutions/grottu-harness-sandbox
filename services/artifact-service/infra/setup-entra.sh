#!/usr/bin/env bash
# Creates the two Entra app registrations the artifact service needs, in the tenant
# you are signed in to with `az login`. Needs an account allowed to create app
# registrations and grant admin consent (e.g. Application Administrator + Privileged
# Role Administrator, or Global Administrator).
#
#   bash infra/setup-entra.sh [--people] [--prefix "Grótta Artifacts"]
#
#   --people   also request Microsoft Graph User.ReadBasic.All and Group.Read.All
#              (delegated) for the people picker in the Artifact tab.
#
# Prints the "artifacts" block for the customer's tenant config. The ids it prints are
# identifiers, not secrets. No client secret is created: sign-in uses the device-code flow.
set -euo pipefail

PREFIX="Grótta Artifacts"
PEOPLE=false
while [ $# -gt 0 ]; do
  case "$1" in
    --people) PEOPLE=true ;;
    --prefix) PREFIX="$2"; shift ;;
    *) echo "Unknown option $1" >&2; exit 1 ;;
  esac
  shift
done

command -v az >/dev/null || { echo "Install the Azure CLI and run az login first." >&2; exit 1; }
GRAPH=https://graph.microsoft.com/v1.0
TENANT_ID=$(az account show --query tenantId -o tsv)
SCOPE_ID=$(uuidgen | tr 'A-Z' 'a-z')
ROLE_ID=$(uuidgen | tr 'A-Z' 'a-z')
echo "Tenant: $TENANT_ID"

# ---------------------------------------------------------------- 1. API registration
echo "Creating \"$PREFIX API\"..."
API_APP_ID=$(az ad app create --display-name "$PREFIX API" --sign-in-audience AzureADMyOrg --query appId -o tsv)
API_OBJ_ID=$(az ad app show --id "$API_APP_ID" --query id -o tsv)

api_body() { # $1 = preAuthorizedApplications JSON array
  cat <<JSON
{
  "identifierUris": ["api://$API_APP_ID"],
  "groupMembershipClaims": "ApplicationGroup",
  "api": {
    "requestedAccessTokenVersion": 2,
    "oauth2PermissionScopes": [{
      "id": "$SCOPE_ID", "value": "artifacts.access", "type": "User", "isEnabled": true,
      "adminConsentDisplayName": "Use the artifact service",
      "adminConsentDescription": "Publish, open and share artifacts as the signed-in user.",
      "userConsentDisplayName": "Use the artifact service",
      "userConsentDescription": "Publish, open and share artifacts as you."
    }],
    "preAuthorizedApplications": $1
  },
  "appRoles": [{
    "id": "$ROLE_ID", "value": "Artifact.Publisher", "isEnabled": true,
    "allowedMemberTypes": ["User"],
    "displayName": "Artifact publisher",
    "description": "May publish new artifacts."
  }]
}
JSON
}
az rest --method PATCH --url "$GRAPH/applications/$API_OBJ_ID" --headers Content-Type=application/json --body "$(api_body '[]')" >/dev/null

az ad sp create --id "$API_APP_ID" >/dev/null
API_SP_ID=$(az ad sp show --id "$API_APP_ID" --query id -o tsv)
# Assignment required: only users and groups assigned to the app can get a token at all.
az rest --method PATCH --url "$GRAPH/servicePrincipals/$API_SP_ID" --headers Content-Type=application/json \
  --body '{"appRoleAssignmentRequired": true}' >/dev/null

# ---------------------------------------------------------------- 2. client registration
echo "Creating \"$PREFIX Client\"..."
CLIENT_APP_ID=$(az ad app create --display-name "$PREFIX Client" --sign-in-audience AzureADMyOrg \
  --is-fallback-public-client true \
  --public-client-redirect-uris "https://login.microsoftonline.com/common/oauth2/nativeclient" \
  --query appId -o tsv)
CLIENT_OBJ_ID=$(az ad app show --id "$CLIENT_APP_ID" --query id -o tsv)

GRAPH_ACCESS=""
if $PEOPLE; then
  # Microsoft Graph delegated: User.ReadBasic.All, Group.Read.All
  GRAPH_ACCESS=',{"resourceAppId":"00000003-0000-0000-c000-000000000000","resourceAccess":[
    {"id":"b340eb25-3456-403f-be2f-af7a0d370277","type":"Scope"},
    {"id":"5f8c59db-677d-491f-a6b8-5f174b11ec52","type":"Scope"}]}'
fi
az rest --method PATCH --url "$GRAPH/applications/$CLIENT_OBJ_ID" --headers Content-Type=application/json --body "{
  \"requiredResourceAccess\": [
    {\"resourceAppId\":\"$API_APP_ID\",\"resourceAccess\":[{\"id\":\"$SCOPE_ID\",\"type\":\"Scope\"}]}$GRAPH_ACCESS
  ]
}" >/dev/null
az ad sp create --id "$CLIENT_APP_ID" >/dev/null

# The client is pre-authorised on the API, so users are never asked to consent to it.
az rest --method PATCH --url "$GRAPH/applications/$API_OBJ_ID" --headers Content-Type=application/json \
  --body "$(api_body "[{\"appId\":\"$CLIENT_APP_ID\",\"delegatedPermissionIds\":[\"$SCOPE_ID\"]}]")" >/dev/null

# ---------------------------------------------------------------- 3. admin consent
echo "Granting admin consent (retrying while the new registrations propagate)..."
for i in 1 2 3 4 5 6; do
  if az ad app permission admin-consent --id "$CLIENT_APP_ID" 2>/dev/null; then CONSENTED=true; break; fi
  CONSENTED=false; sleep 10
done
$CONSENTED || echo "WARNING: admin consent failed; grant it in Entra > App registrations > $PREFIX Client > API permissions." >&2

cat <<EOF

Done. Two more things in the Entra admin centre, under Enterprise applications > "$PREFIX API":
  1. Users and groups: assign the company-wide group (everyone who may open artifacts),
     and assign the people who may publish to the "Artifact publisher" role.
     Any group people should be able to share with must also be assigned here.
  2. Conditional Access: apply your usual policy (MFA, compliant device) to this app.

Deploy the service with:  az deployment group create ... -p apiClientId=$API_APP_ID

Then put this in the tenant config ("url" is the serviceUrl output of the deployment):

  "artifacts": {
    "url": "https://<serviceUrl>",
    "tenantId": "$TENANT_ID",
    "clientId": "$CLIENT_APP_ID",
    "apiClientId": "$API_APP_ID",
    "people": $PEOPLE
  }
EOF

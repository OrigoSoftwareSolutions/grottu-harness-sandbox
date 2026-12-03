# Grótta for DeepSeek Harness: admin and user guide

Part 1 is for the organisation's administrator and is done once. Part 2 is for everyone who uses Grótta.

---

## Part 1: Administrator

You set up three things in your own Microsoft tenant and Azure subscription:

- two Entra app registrations, for sign-in;
- a small artifact service, with its blob storage;
- a tenant file that is handed out with the installer.

Your artifacts never leave your tenant.

### Step 1: Get the admin bundle and sign in to Azure

Download `artifact-service.zip` from [Origo's release page](https://github.com/OrigoSoftwareSolutions/grottu-harness-sandbox/releases/latest), unzip it, and open a terminal in that folder. Sign in to your tenant with the Azure CLI:

```sh
az login
az account show --query "{tenant:tenantId, subscription:name}"
```

The account needs rights to create app registrations and grant admin consent: Application Administrator plus Privileged Role Administrator, or Global Administrator. It also needs Contributor on the subscription where the service will run. The second command should show your tenant and the intended subscription.

### Step 2: Create the Entra app registrations

```sh
bash infra/setup-entra.sh --people
```

This creates two app registrations, **Grótta Artifacts API** and **Grótta Artifacts Client**, and grants admin consent.

- `--people` also requests read access to users and groups, so the share dialog can offer a people picker. Leave it out if you don't want that.
- No client secret is created; sign-in uses device codes.

At the end the script prints an `"artifacts"` block with the tenant ID, client ID and API client ID. Keep it, and note the API client ID for step 3.

### Step 3: Deploy the Azure resources

```sh
az group create -n rg-grotta-artifacts -l swedencentral
az deployment group create -g rg-grotta-artifacts -f infra/main.bicep \
  -p name=<short name, 3–11 letters/digits> apiClientId=<API client ID from step 2>
```

This creates three things in your subscription:

- **A storage account with a private `artifacts` blob container.** Key access is off, and soft delete and versioning are on, so content can be recovered.
- **A Linux App Service** that runs the service with its own managed identity.
- **A role assignment** that lets that identity, and only it, read and write the container.

Optional choices:

- **Region:** use any region that suits you.
- **IP restriction:** to restrict who can reach the service (for example office and VPN addresses), add `allowedIpRanges='["1.2.3.4/32"]'`. Without it, every request still needs a valid sign-in from your tenant.

The deployment prints `webAppName` (needed in step 4) and `serviceUrl` (the artifact service URL for step 6).

How access works: each artifact is a folder of files, stored as blobs in the container. Its sharing list covers every file in it and every saved version.

| Role | Can do |
| --- | --- |
| Viewer | open the artifact |
| Editor | publish new versions of the whole folder |
| Co-owner | everything an editor can, plus manage access |
| Original owner | everything, including deleting the artifact |

Saving never overwrites: each version is immutable and earlier versions stay readable.

### Step 4: Put the service code on the App Service

```sh
zip -r artifact-service-app.zip src package.json
az webapp deploy -g rg-grotta-artifacts -n <webAppName> --src-path artifact-service-app.zip --type zip
curl -s -o /dev/null -w "%{http_code}\n" <serviceUrl>/healthz
```

The last command should print `200`. If it doesn't, run `az webapp log tail -g rg-grotta-artifacts -n <webAppName>`; the service names any missing setting when it refuses to start.

### Step 5: Decide who can use it

In the Entra admin centre, open **Enterprise applications → Grótta Artifacts API → Users and groups**.

- **Everyone who should open artifacts:** assign the company-wide group, or the group that should have access. Assignment is required on this app, so anyone not assigned cannot sign in to it.
- **People who may publish:** assign them, or a group, to the **Artifact publisher** role. Everyone else can only open what is shared with them.
- **Groups people should share with:** assign any group used in sharing as well. Only assigned groups appear in users' sign-in tokens.

Then apply your usual Conditional Access policy to this app, such as MFA or compliant devices.

### Step 6: Write the tenant file

Create `tenant.json`:

```json
{
  "organisation": "Example hf.",
  "artifacts": {
    "url": "<serviceUrl from step 3>",
    "tenantId": "<from step 2>",
    "clientId": "<from step 2>",
    "apiClientId": "<from step 2>",
    "people": true
  }
}
```

- **`people`:** set it to `true` only if you used `--people` in step 2.
- **Secrets:** the file holds only identifiers, so it can be emailed or stored anywhere.
- **Pre-fill only:** it fills in the connection form for users and never overwrites settings a user has already saved.

### Step 7: Get Grótta API keys

Each user needs a Grótta API key; Origo issues them. Do not put keys in `tenant.json`. Hand them out the way you normally distribute credentials, for example through a password manager. Users paste their key into the connection form, and it is stored in DeepSeek Harness's own credential store.

### Step 8: Deploy the installer

Download the installer for each platform from [Origo's release page](https://github.com/OrigoSoftwareSolutions/grottu-harness-sandbox/releases/latest). Deploy `tenant.json` with or before the installer: it is read only the first time Grótta is set up for a user.

- **Mac, through Jamf or Intune:** deploy `tenant.json` to `/Library/Application Support/Origo/Grotta Harness/tenant.json`, then the `.pkg`.
  - If DeepSeek Harness is missing, the installer fetches the signed app from DeepSeek.
  - If you manage DeepSeek Harness yourself, also deploy an empty file named `skip-deepseek-install` to that folder.
- **Windows, through Intune:** add the `.msi` as a line-of-business app with install behaviour set to **User**:
  ```
  msiexec /i Grotta-for-DeepSeek-Harness-<version>.msi /qn ORIGO_TENANT="<path to tenant.json>"
  ```
  Alternatively, place `tenant.json` next to the `.msi`.
- **By hand:** put `tenant.json` next to the installer and open the installer.

### Step 9: Test with a pilot user

Ask one assigned user to follow Part 2. All six connection checks should return HTTP 200. If one fails, it points back to a step above:

| Check that fails | Look at |
| --- | --- |
| Microsoft Entra tenant | tenant ID in `tenant.json` (step 6) |
| Artifact service reachable | URL, network or IP restriction (steps 3–4) |
| Signed in | app registrations and consent (step 2) |
| Artifact service accepts your sign-in (401/403) | user or group assignment (step 5) |
| Blob storage (503) | the service's storage role (step 3) |
| Grótta model | the user's API key (step 7) |

Logs:

- **Mac:** `~/Library/Logs/Origo/grotta-harness.log`
- **Windows:** `%LOCALAPPDATA%\Origo\GrottaHarness\logs\sync.log`
- **The service:** `az webapp log tail -g rg-grotta-artifacts -n <webAppName>`

### Step 10: Roll out and maintain

Once the pilot passes, deploy to everyone.

- **Updates:** each computer checks Origo's release feed at most once an hour, and at once when DeepSeek Harness has updated itself. It installs the newest Grótta release that is tested with its DeepSeek Harness. Users are told when DeepSeek Harness is newer than any Grótta release yet; Grótta keeps working and updates when a matching release appears.
- **The artifact service does not update itself.** When Origo publishes a new service version, repeat step 4 with the new zip.
- **New staff:** assign them as in step 5 and give them a key as in step 7.
- **Removing Grótta:**
  - **Mac computers:** `sudo "/Library/Application Support/Origo/Grotta Harness/uninstall.sh"`
  - **Windows computers:** uninstall from Settings → Apps.
  - **Azure:** delete the `rg-grotta-artifacts` resource group and the two app registrations.

---

## Part 2: User

### Step 1: Install

If your IT department has installed Grótta for you, skip to step 2. Otherwise, your administrator gives you an installer and a `tenant.json` file: put both in the same folder and open the installer.

- If DeepSeek Harness is not on your computer yet, the installer installs it too.
- Nothing else is needed: Grótta uses DeepSeek Harness's own components.

### Step 2: Open DeepSeek Harness

Open DeepSeek Harness. If it has never been opened on this computer, Grótta is added within a few minutes, and a notification asks you to restart it. Restart it.

### Step 3: Connect Grótta

A **Connect Grótta** window covers the app until everything is connected.

1. **Organisation details:** the artifact service URL and three IDs are usually filled in already. If not, choose **Paste tenant config…** and paste the file from your administrator.
2. **Grótta model:** the endpoint is filled in. Paste your **Grótta API key**, then choose **Check connections**. Pick a model from the list Grótta offers, or keep the suggested one.
3. **Sign in:** a code and a Microsoft link appear. Open the link, enter the code, and sign in with your work account. The window notices by itself when you are done.
4. **Save:** when all six checks show HTTP 200, choose **Save and continue**. Grótta is now a model in DeepSeek Harness and your default model, and the app opens.

From now on the window does not block you again.

### Step 4: Everyday use

- **Chatting:** Grótta is your default model. You can see it, and change its key, endpoint or models, under **Settings → Models → Grótta**, like any other model.
- **Artifacts:** ask the assistant to make a page, report or tool, and it opens in the **Artifact** tab beside the conversation.
  - From there you can share it with people or groups in your organisation, or with the whole organisation.
  - New artifacts are private to you until you share them.
  - Each change you publish is a new version; earlier versions are kept.

### Step 5: When something stops working

If Grótta, sign-in or the artifact service stops answering, a banner in the corner says what failed and what to do. The assistant is told the same, so it can explain instead of trying things that cannot work. The app stays usable.

- **Check again:** the banner's button reruns the checks once you have fixed the problem.
- **Change settings:** opens the settings described in step 6.
- **Minimise:** shrinks the banner to a small pill; it stays until the problem is fixed.

### Step 6: Changing settings later

Open **Settings → Grótta connection**. Each part is checked and saved on its own, so one part can be fixed while another is down:

| Section | What it does |
| --- | --- |
| Status | latest result of every check, and **Check now** |
| Work account | who is signed in; **Sign in** and **Sign out** |
| Grótta model | the Grótta model provider and your default model; **Make Grótta the default model** if you switched away, and a form to set Grótta up again if it was removed under Settings → Models |
| Artifact service | the URL and IDs; paste or copy a tenant config (the copy holds no secrets and can be shared with colleagues) |
| Reset this computer | removes the connection settings, the stored key and your sign-in; the Connect Grótta window then appears again, as on first start |

Nothing is saved unless its checks return HTTP 200.

### Updates

Grótta updates itself. When an update is installed, a notification asks you to restart DeepSeek Harness.

---

*This guide was drafted with AI assistance.*

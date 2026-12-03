# @origo/setup

The connection gate and monitor.

**Until the first full pass** on a machine, a full-window gate covers the app, with no close or skip. It shows the setup form, or the failing checks with "Check again". It opens once all six checks return HTTP 200, and the machine is then marked as validated (`origo-setup.json` in the profile).

**After that it never blocks again.** The host keeps checking at launch and every `recheckMinutes` (default 5). When something fails:

- **The user** sees a banner in the corner saying what failed and what to do, with "Check again" and "Change settings". The banner can be minimised to a small pill but stays until the problem is fixed.
- **The agent** gets a notice at the start of its next step listing what failed, what it means for its work, and what the user should do. It is told once per change in what is failing, and once when everything recovers.

## Changing things later

Settings has a **Grótta connection** section. The banner's "Change settings" opens the same section in a window. Each part can be changed on its own at any time:

- **Status:** the latest result of every check, with "Check now".
- **Work account:** who is signed in, "Sign in" (shows the code to enter and waits), "Sign out".
- **Grótta model:** the provider's endpoint, models, whether a key is stored and the current default model, with "Test Grótta now" and "Make Grótta the default model". If the provider was deleted on the Models page, this card sets it up again; a key still stored is reused. Grótta is an ordinary model provider, so its key, endpoint and models are changed under Settings → Models → Grótta like any other model. The gate reads them from there live, so any change made there is what gets checked. Because Grótta is checked on its own, a revoked key can be fixed while the artifact service is down.
- **Artifact service:** URL, the three Entra IDs and the people picker. Paste or copy them as a tenant config; the copy holds no secrets. "Check" and "Check and save" run only the five artifact checks, so the connection can be changed while Grótta is down.
- **Reset this computer:** removes the settings, the stored key, the sign-in and the validation record. The first-run gate then blocks again until everything passes. Use it when a computer changes hands or the organisation changes.

Nothing is saved unless the checks for that part return HTTP 200. Anything that removes something asks for confirmation first.

| Check | Request | Passes on |
| --- | --- | --- |
| Microsoft Entra tenant | `GET login.microsoftonline.com/<tenant>/v2.0/.well-known/openid-configuration` | 200 |
| Artifact service reachable | `GET <service>/healthz` | 200 |
| Grótta model | the harness's own "fetch models" test of the Grótta model provider: `GET <endpoint>/models` with its key, as the Models page runs it | 200 |
| Signed in | device-code sign-in with the client registration | a token |
| Service accepts sign-in | `GET <service>/v1/artifacts` with that token | 200 |
| Blob storage | `GET <service>/v1/health` with that token: the service writes, reads and deletes a probe blob | 200 |

The setup form asks for the artifact service URL, the three Entra IDs, and the Grótta endpoint, API key and model. The endpoint and model come pre-filled; after a check, the model is picked from the ones Grótta offers. Saving creates the "Grótta" model provider on the Models page, exactly as the Models page's own custom-provider card would (same settings, key stored as `GROTTA_API_KEY`). It then makes Grótta the default model. From then on it is an ordinary item on the Models page. A tenant config from the administrator can be pasted instead. Saving is only possible when every check passes; it writes `artifact-sharing.json` and stores the key in DeepSeek Harness's credential store. No Azure or storage secret is ever asked for or kept on the machine.

No model is involved anywhere: fixed UI, fixed HTTP checks and fixed text.

# Google Drive access from the EC2 agent

This connects the EC2 directly to Drive, independently of ChatGPT plugins or Telegram's ability to display connection buttons. It requests **read-only** access to existing Drive files. No public callback service or extra AWS resource is needed.

## One-time Google setup

1. Select or create a Google Cloud project and enable the **Google Drive API**.
2. In **Google Auth Platform**, configure Branding and Audience. For an External app in Testing, add the Google account that owns the Drive as a test user. An organization-only app can use Internal if the account belongs to that Workspace organization.
3. Under Data Access, add `https://www.googleapis.com/auth/drive.readonly`.
4. Under Clients, create a **Desktop app** OAuth client, named `EC2 agent Drive`. Download the JSON and give that file to the agent. A service-account key is not the right file.

## Authorize over Telegram

```bash
scripts/google-drive start --client-json /private/path/client.json
```

The agent sends the printed Google consent URL to the user. After approval, Google redirects to `http://127.0.0.1:8765/`. On a remote phone/computer this page will not load: copy the **entire address**, including `code` and `state`, and return it to the agent. This uses the desktop loopback redirect with PKCE; it does not use the retired out-of-band OAuth endpoint.

Feed the returned URL through stdin or a private file, not a shell argument/history:

```bash
scripts/google-drive finish --response-file /private/path/redirect.txt
scripts/google-drive list --limit 5
scripts/google-drive list --query 'scan'
```

Authorization requires matching state and the pending PKCE verifier, with a local 15-minute timeout. Credentials live outside Git in `~/.config/agent-google-drive/` (directory 0700, files 0600); access tokens refresh automatically. Neither tokens nor Google error response bodies are printed. Do not commit credential JSON or the returned URL. Delete temporary received JSON/redirect files after import.

External apps left in Testing may have their refresh tokens expire after seven days for this scope. Use an appropriate production/internal configuration if durable access is required. The user's Google Account > Third-party connections can revoke access at any time.

The helper currently supports authorization and file listing/search. Downloads and Google Docs/Sheets exports can be added when required by a task.

References: https://developers.google.com/identity/protocols/oauth2/native-app and https://developers.google.com/workspace/drive/api/guides/api-specific-auth

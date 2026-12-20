# DocuSpace — Local-first document workspace

DocuSpace is a GitHub Pages-ready static web app starter. Users sign in with Google, store files locally in the browser (IndexedDB), and can optionally sync them to a private `DocuSpace` folder in their own Google Drive. An Apps Script backend writes verified user/document/activity/location events into a Google Sheets admin workbook. Admins read those sheets from a restricted admin page.

> This repository is an MVP starter, not a fully audited commercial service. Review the security and deployment notes below before inviting public users or processing sensitive documents.

## Implemented in this starter

- Google Sign-In (Google Identity Services).
- Local file storage using IndexedDB, scoped by the signed-in email in the app UI.
- Upload and download files in common formats (the upload field accepts all file types; preview depends on browser support).
- Google Drive connection per user using the `drive.file` OAuth scope.
- Automatic creation of a `My Drive/DocuSpace` folder for the connected Google account.
- Resumable upload to that user's Drive; uploaded/processed files are also stored in the current browser's IndexedDB.
- Google Drive sync for locally uploaded files that were not synced yet.
- File search, file-type filters, sorting, preview for PDF/image/audio/video, and delete/trash.
- Local folder creation and Google Drive folder creation.
- PDF merge, split by page ranges, reorder/extract selected pages, and JPG/PNG to PDF using `pdf-lib` in the browser.
- Optional location sharing with a visible on/off control; location updates are sent only while the user has explicitly enabled sharing and the page is open.
- Optional administrator Viewer access to the user's DocuSpace Drive folder. It is off by default.
- Admin console for Users, Documents, ActivityLogs, and Locations, reading from Google Sheets.

## Storage behavior: important distinction

1. **Local copy:** stored in IndexedDB in the browser profile/device where the user uploaded or processed the file. It remains after the tab closes, but it is not a cross-device backup. Clearing browser data, changing browser profiles, or device failure can remove this copy. Browser storage quotas vary.
2. **Cloud copy:** after the user connects Google Drive and grants `drive.file`, the app uploads each file to `My Drive/DocuSpace` in that signed-in Google account. The Drive owner is that Google user, and the file consumes that user's Drive quota.
3. **Cloud-only files:** files found in the DocuSpace Drive folder are listed in the app. The file bytes are cached to IndexedDB when the user previews/downloads them.
4. **Drive permission:** the app does not share a user's files with the admin by default. The user may turn on **Administrator backup access** in Settings. This shares the DocuSpace folder as Viewer to the emails in `adminEmails`. The admin can then open/download files from the folder. Turning it off removes those user-level permissions created for those admin emails.
5. **Google Sheets:** Sheets contains metadata and audit events, not the document binaries. It is an admin monitoring/reporting surface, not the actual file storage.

## 1. Create Google Cloud project

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/).
2. Enable **Google Drive API** and **Google Sheets API**.
3. Configure the OAuth consent screen. Add your app name, support email, developer contact, and privacy-policy URL.
4. Create an OAuth Client ID of type **Web application**.
5. Add the origin where the app will run to **Authorized JavaScript origins**. Example: `https://YOUR_GITHUB_USERNAME.github.io`. For a custom domain, add `https://your-domain.example`.
6. Copy the Web Client ID. During development, add Google accounts as test users if the consent screen is in Testing status.
7. For a public commercial launch, complete the OAuth app publishing/verification requirements that Google applies to the requested scopes and the product's branding/domain.

The Drive scope used here is `https://www.googleapis.com/auth/drive.file`, which is limited to files created/opened by this app or explicitly selected for it. The app does not request broad access to every file in a user's Drive.

## 2. Create the Google Sheets + Apps Script backend

1. Open [Google Apps Script](https://script.google.com/) and create a standalone project named `DocuSpace Admin API`.
2. Replace the contents of `Code.gs` with `apps-script/Code.gs` from this repository.
3. In Apps Script, open **Project Settings → Script Properties** and add:
   - `GOOGLE_CLIENT_ID` = the same OAuth Web Client ID used in `config.js`.
4. In the editor, run `initializeDocuSpace()` once and approve the requested spreadsheet permissions. It creates a workbook named `DocuSpace - Admin Database`, creates the tabs and headers, and saves `SHEET_ID` as a Script Property.
5. Copy the spreadsheet ID from the workbook URL. Share the spreadsheet with each admin account as **Viewer** (or Editor if the admin must maintain it manually).
6. Choose **Deploy → New deployment → Web app**.
7. Set **Execute as: Me**. Set **Who has access: Anyone**. Deploy and copy the `/exec` URL.
8. Add that URL to `config.js` as `appsScriptUrl`.

The public Apps Script URL does not by itself grant write access. Each POST contains a Google ID token. The Apps Script verifies the token with Google and checks issuer, audience, expiry, and verified email before writing anything. The browser uses a simple cross-origin write-only POST; therefore it cannot read the Apps Script response. Confirm records appear in Sheets during setup.

## 3. Configure the frontend

Edit `config.js`:

```js
window.DOCUSPACE_CONFIG = {
  googleClientId: "YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID.apps.googleusercontent.com",
  appsScriptUrl: "https://script.google.com/macros/s/DEPLOYMENT_ID/exec",
  adminSpreadsheetId: "YOUR_ADMIN_GOOGLE_SHEET_ID",
  adminEmails: ["admin@example.com"],
  maxUploadMB: 100
};
```

`adminEmails` is the frontend allowlist for the admin menu; each listed admin must also be granted Viewer access to the Google Sheet. These are public configuration values; never place client secrets, service-account JSON, private keys, or refresh tokens in this file.

## 4. Publish on GitHub Pages

1. Create a GitHub repository, for example `docuspace`.
2. Upload the contents of this folder to the repository root (keep `index.html`, `app.js`, `styles.css`, and `config.js` at the root).
3. Open **Settings → Pages**.
4. Select **Deploy from a branch**, choose `main` and `/ (root)`, then save.
5. Open the generated GitHub Pages URL over HTTPS.
6. Verify the authorized JavaScript origin in Google Cloud matches the host's origin (domain only; do not include repository path).

GitHub Pages hosts the frontend only. The Apps Script web app is the backend that writes Google Sheets. Do not commit private credentials.

## 5. Admin console access

- Sign into the frontend with an email listed in `adminEmails`.
- Open **Admin console**.
- Click **Refresh data** and approve the `spreadsheets.readonly` permission.
- The admin Google account must have at least Viewer access to the admin spreadsheet.

The front-end email allowlist is only a navigation/UI guard. Actual access to the admin workbook is still enforced by Google Sheets permissions. Keep the spreadsheet private and share it only with approved admins.

## 6. Location sharing and backup access

- Location sharing is off by default. The user must enable it in Settings and grant the browser's location permission. Updates are sent while the app page is open (not in the background after closing the browser). Turning the switch off asks Apps Script to remove that user's historical location rows from the Locations sheet.
- Administrator backup access is off by default. Turning it on gives configured admin emails Viewer access to the user's `DocuSpace` Drive folder. This is a broad folder-level permission over files in that folder. Users should be clearly informed before enabling it.

## 7. Local development

Because this app uses Google OAuth and geolocation, run it from an HTTPS origin or `http://localhost` (not `file://`). Any simple static server works, for example:

```bash
python -m http.server 8080
```

Then open `http://localhost:8080` and add `http://localhost:8080` to the OAuth client's authorized JavaScript origins.

## Current MVP limitations

- Drive access tokens are held in memory and expire; users may need to reconnect Drive after reloading the page or when the token expires. No refresh token is stored in this static frontend.
- Local IndexedDB storage is specific to the current browser/device and subject to browser quotas and eviction policies.
- Uploads larger than the configured limit are rejected by the UI. The resumable Drive upload flow should still be load-tested for your hosting/domain and large media files.
- PDF tools currently support merge, split ranges, page reorder/extraction, page rotation, and JPG/PNG-to-PDF. Office conversion, OCR, compression, watermarking, and video/audio transcoding are not implemented in this MVP.
- Office documents and some media formats may not preview in-browser; users can download them.
- The admin console reads Sheets directly with the administrator's Google account. Admins must be granted Viewer access to the workbook.
- Google Sheets is not a high-throughput transactional database. For a larger commercial service, move core user/session/entitlement state and high-volume audit/event processing to PostgreSQL or another production database, keeping Sheets as an admin reporting mirror.
- Apps Script is a lightweight event collector, not a full production API gateway. Add rate limiting, abuse monitoring, request-size limits, structured error reporting, and security review before public launch.
- There is no payment/subscription system, team workspace, virus scanning, true document editing, or automated disaster-recovery backup in this starter.

## Recommended production hardening before commercial launch

- Use a proper backend with Authorization Code Flow + PKCE, server-side token handling, per-user data isolation, CSRF protection, rate limiting, and secure token revocation.
- Add Google OAuth consent-screen verification and a verified custom domain/privacy policy.
- Add file scanning, quotas, background processing, retry queues, observability, backups, and disaster-recovery drills.
- Encrypt sensitive metadata at rest and formalize retention/deletion processes.
- Add user data export/delete flows, terms of service, privacy notices, and admin audit controls.
- Review compliance with Indonesia's Personal Data Protection Law (UU PDP) and any markets where the service will be offered.

## License

Starter source code is provided for evaluation and adaptation. Add a license before distributing it as an open-source project.

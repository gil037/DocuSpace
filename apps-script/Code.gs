/**
 * DocuSpace Google Apps Script backend.
 * Deploy as a Web App: Execute as ME; Who has access: ANYONE.
 * The client sends a Google ID token. This script verifies it with Google's
 * tokeninfo endpoint before accepting any user/document/location event.
 *
 * Script Properties required:
 *   GOOGLE_CLIENT_ID = OAuth Web client ID
 *   SHEET_ID         = created by initializeDocuSpace() or set manually
 */

const DOCUSPACE_SHEETS = {
  Users: ['CreatedAt', 'GoogleUserId', 'Name', 'Email', 'Picture', 'Status', 'LastSeen', 'DriveFolderId', 'DriveFolderUrl', 'LocationSharing', 'LocationConsentUpdatedAt'],
  Documents: ['Timestamp', 'GoogleUserId', 'Email', 'FileName', 'MimeType', 'SizeBytes', 'Action', 'DriveFileId', 'DriveUrl', 'Status'],
  ActivityLogs: ['Timestamp', 'GoogleUserId', 'Email', 'Action', 'Details', 'UserAgent'],
  Locations: ['Timestamp', 'GoogleUserId', 'Email', 'Latitude', 'Longitude', 'Accuracy', 'Consent'],
  Backups: ['Timestamp', 'GoogleUserId', 'Email', 'FolderId', 'FolderUrl', 'AccessGranted', 'Notes'],
  Subscriptions: ['Timestamp', 'GoogleUserId', 'Email', 'Plan', 'Status', 'PeriodEnd'],
  SystemLogs: ['Timestamp', 'Level', 'Action', 'Message']
};

/** Run once from the Apps Script editor. Creates the admin spreadsheet. */
function initializeDocuSpace() {
  const properties = PropertiesService.getScriptProperties();
  let spreadsheetId = properties.getProperty('SHEET_ID');
  let spreadsheet;
  if (spreadsheetId) {
    spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  } else {
    spreadsheet = SpreadsheetApp.create('DocuSpace - Admin Database');
    spreadsheetId = spreadsheet.getId();
    properties.setProperty('SHEET_ID', spreadsheetId);
  }
  Object.keys(DOCUSPACE_SHEETS).forEach(name => {
    let sheet = spreadsheet.getSheetByName(name);
    if (!sheet) sheet = spreadsheet.insertSheet(name);
    const headers = DOCUSPACE_SHEETS[name];
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#ecebff');
    }
  });
  const defaultSheet = spreadsheet.getSheetByName('Sheet1');
  if (defaultSheet && spreadsheet.getSheets().length > 1) spreadsheet.deleteSheet(defaultSheet);
  Logger.log('DocuSpace Admin Spreadsheet ID: ' + spreadsheetId);
  Logger.log('Spreadsheet URL: ' + spreadsheet.getUrl());
  return spreadsheet.getUrl();
}

function doGet() {
  return jsonOutput_({ service: 'DocuSpace Admin API', status: 'ok', message: 'POST an authenticated event.' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const claims = verifyGoogleIdToken_(body.idToken);
    if (!claims) return jsonOutput_({ ok: false, error: 'Unauthorized' });
    const action = String(body.action || '');
    const email = String(claims.email || '').toLowerCase();
    const userId = String(claims.sub || '');
    const now = new Date();

    lock.waitLock(15000);
    const spreadsheet = getSpreadsheet_();
    if (action === 'register') {
      upsertUser_(spreadsheet, claims, now);
    } else if (action === 'driveFolder') {
      updateUserDriveFolder_(spreadsheet, claims, body, now);
    } else if (action === 'locationConsent') {
      updateLocationConsent_(spreadsheet, claims, !!body.consent, now);
    } else if (action === 'locationStop') {
      removeUserLocations_(spreadsheet, email);
      updateLocationConsent_(spreadsheet, claims, false, now);
      appendActivity_(spreadsheet, userId, email, 'location_sharing_stopped', 'User stopped location sharing', now);
    } else if (action === 'location') {
      if (body.consent !== true) throw new Error('Location consent is required.');
      const latitude = Number(body.latitude), longitude = Number(body.longitude), accuracy = Number(body.accuracy);
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        throw new Error('Invalid coordinates.');
      }
      const sheet = spreadsheet.getSheetByName('Locations');
      sheet.appendRow([now, userId, email, latitude, longitude, Number.isFinite(accuracy) ? accuracy : '', true]);
      updateLocationConsent_(spreadsheet, claims, true, now);
    } else if (action === 'document') {
      appendDocument_(spreadsheet, claims, body, now);
    } else if (action === 'event') {
      appendActivity_(spreadsheet, userId, email, String(body.event || 'event'), String(body.details || '').slice(0, 500), now);
    } else {
      throw new Error('Unsupported action.');
    }
    return jsonOutput_({ ok: true });
  } catch (error) {
    try { console.error(error); } catch (_) {}
    return jsonOutput_({ ok: false, error: String(error.message || error) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function verifyGoogleIdToken_(idToken) {
  if (!idToken || typeof idToken !== 'string') throw new Error('Missing Google ID token.');
  const properties = PropertiesService.getScriptProperties();
  const clientId = properties.getProperty('GOOGLE_CLIENT_ID');
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID script property is missing.');
  const response = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (response.getResponseCode() !== 200) throw new Error('Google ID token verification failed.');
  const claims = JSON.parse(response.getContentText());
  const issuerValid = ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss);
  const audienceValid = claims.aud === clientId;
  const emailValid = String(claims.email_verified) === 'true';
  const expiryValid = Number(claims.exp) * 1000 > Date.now();
  if (!issuerValid || !audienceValid || !emailValid || !expiryValid || !claims.sub || !claims.email) {
    throw new Error('Google identity claims are invalid.');
  }
  return claims;
}

function getSpreadsheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (!id) throw new Error('SHEET_ID is missing. Run initializeDocuSpace() first.');
  return SpreadsheetApp.openById(id);
}

function safeCell_(value, maxLength) {
  let text = String(value == null ? '' : value).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, maxLength || 500);
  // Prevent spreadsheet formula injection from user-controlled names/details.
  if (/^[\s]*[=+@-]/.test(text)) text = "'" + text;
  return text;
}

function trustedDriveLink_(value) {
  const url = String(value || '');
  return /^https:\/\/drive\.google\.com\//i.test(url) ? url : '';
}

function upsertUser_(spreadsheet, claims, now) {
  const sheet = spreadsheet.getSheetByName('Users');
  const rows = sheet.getDataRange().getValues();
  const email = String(claims.email).toLowerCase();
  let rowNumber = -1;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][1]) === String(claims.sub) || String(rows[i][3]).toLowerCase() === email) {
      rowNumber = i + 1; break;
    }
  }
  if (rowNumber === -1) {
    sheet.appendRow([now, claims.sub, safeCell_(claims.name || '', 160), email, trustedDriveLink_(claims.picture || '') || safeCell_(claims.picture || '', 500), 'active', now, '', '', false, '']);
  } else {
    const old = rows[rowNumber - 1];
    sheet.getRange(rowNumber, 1, 1, 11).setValues([[
      old[0] || now, claims.sub, safeCell_(claims.name || old[2] || '', 160), email,
      trustedDriveLink_(claims.picture || '') || safeCell_(claims.picture || old[4] || '', 500), 'active', now, old[7] || '', old[8] || '', old[9] === true, old[10] || ''
    ]]);
  }
}

function updateUserDriveFolder_(spreadsheet, claims, body, now) {
  upsertUser_(spreadsheet, claims, now);
  const sheet = spreadsheet.getSheetByName('Users');
  const row = findUserRow_(sheet, claims);
  if (row > 0) {
    sheet.getRange(row, 8, 1, 2).setValues([[safeCell_(body.folderId || '', 160), trustedDriveLink_(body.folderUrl || '')]]);
  }
}

function updateLocationConsent_(spreadsheet, claims, consent, now) {
  upsertUser_(spreadsheet, claims, now);
  const sheet = spreadsheet.getSheetByName('Users');
  const row = findUserRow_(sheet, claims);
  if (row > 0) sheet.getRange(row, 10, 1, 2).setValues([[!!consent, now]]);
}

function findUserRow_(sheet, claims) {
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][1]) === String(claims.sub)) return i + 1;
  }
  return -1;
}

function appendDocument_(spreadsheet, claims, body, now) {
  const sheet = spreadsheet.getSheetByName('Documents');
  sheet.appendRow([
    now, claims.sub, String(claims.email).toLowerCase(), safeCell_(body.fileName || '', 240),
    safeCell_(body.mimeType || '', 120), Math.max(0, Number(body.size || 0)), safeCell_(body.operation || 'unknown', 80),
    safeCell_(body.driveFileId || '', 160), trustedDriveLink_(body.driveUrl || ''), safeCell_(body.status || 'recorded', 80)
  ]);
  appendActivity_(spreadsheet, claims.sub, String(claims.email).toLowerCase(), 'document_' + String(body.operation || 'event'), String(body.fileName || '').slice(0, 240), now);
}

function appendActivity_(spreadsheet, userId, email, action, details, now) {
  const sheet = spreadsheet.getSheetByName('ActivityLogs');
  sheet.appendRow([now, userId, email, safeCell_(action, 100), safeCell_(details, 500), 'Web browser']);
}

function removeUserLocations_(spreadsheet, email) {
  const sheet = spreadsheet.getSheetByName('Locations');
  const values = sheet.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) {
    if (String(values[i][2]).toLowerCase() === String(email).toLowerCase()) sheet.deleteRow(i + 1);
  }
}

function jsonOutput_(object) {
  return ContentService.createTextOutput(JSON.stringify(object)).setMimeType(ContentService.MimeType.JSON);
}

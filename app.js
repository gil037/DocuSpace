const CONFIG = window.DOCUSPACE_CONFIG || {};
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const DB_NAME = 'docuspace-local-v1';
const DB_VERSION = 1;
const state = {
  user: null, idToken: null, driveToken: null, driveTokenExpiry: 0,
  driveFolderId: null, db: null, files: [], folders: [], activities: [],
  view: 'dashboard', geoWatchId: null, lastLocationSent: 0,
  adminToken: null, adminTokenExpiry: 0, pdfLibrary: null,
  selectedPdf: new Set(),
};
let driveTokenClient = null;
let adminTokenClient = null;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type === 'error' ? 'error' : type === 'success' ? 'success' : ''}`;
  node.textContent = message;
  $('#toast-region').append(node);
  window.setTimeout(() => node.remove(), 3800);
}
function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatBytes(bytes = 0) {
  if (!Number(bytes)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
}
function getExt(name = '') { return name.includes('.') ? name.split('.').pop().toLowerCase() : ''; }
function fileCategory(file) {
  const ext = getExt(file.name);
  if (ext === 'pdf' || file.mimeType === 'application/pdf') return 'pdf';
  if (['jpg','jpeg','png','gif','webp','svg','bmp','tif','tiff'].includes(ext) || (file.mimeType || '').startsWith('image/')) return 'image';
  if (['doc','docx','odt','rtf','txt','xls','xlsx','csv','ods','ppt','pptx','odp'].includes(ext)) return 'office';
  if (['mp3','wav','aac','m4a','flac','mp4','mov','avi','mkv','webm'].includes(ext) || /^(audio|video)\//.test(file.mimeType || '')) return 'media';
  return 'other';
}
function fileTypeLabel(file) {
  const ext = getExt(file.name).toUpperCase();
  return ext ? ext.slice(0, 5) : 'FILE';
}
function iconClass(file) { return `type-${fileCategory(file)}`; }
function isAdmin(email) { return (CONFIG.adminEmails || []).map(x => x.toLowerCase()).includes((email || '').toLowerCase()); }
function trustedDriveUrl(value) { const url = String(value || ''); return /^https:\/\/drive\.google\.com\//i.test(url) ? url : ''; }
function configReady() {
  return CONFIG.googleClientId && !CONFIG.googleClientId.startsWith('YOUR_') && CONFIG.appsScriptUrl && !CONFIG.appsScriptUrl.startsWith('YOUR_');
}

// ---------- IndexedDB: local-first document storage ----------
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('activities')) db.createObjectStore('activities', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function storeRecord(storeName, record) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}
function deleteRecord(storeName, id) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
function getAllRecords(storeName) {
  return new Promise((resolve, reject) => {
    const request = state.db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}
function getRecord(storeName, id) {
  return new Promise((resolve, reject) => {
    const request = state.db.transaction(storeName, 'readonly').objectStore(storeName).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}
async function refreshLocalData() {
  const [files, folders, activities] = await Promise.all([
    getAllRecords('files'), getAllRecords('folders'), getAllRecords('activities')
  ]);
  state.files = files.filter(f => f.ownerEmail === state.user?.email && f.status !== 'deleted');
  state.folders = folders.filter(f => f.ownerEmail === state.user?.email);
  state.activities = activities.filter(a => a.ownerEmail === state.user?.email).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
  renderAll();
}
async function addActivity(action, details = '') {
  const activity = {
    id: crypto.randomUUID(), ownerEmail: state.user.email, action, details,
    createdAt: new Date().toISOString()
  };
  await storeRecord('activities', activity);
  await logBackend({ action: 'event', event: action, details });
  state.activities.unshift(activity);
  renderActivity();
}

// ---------- Google authentication ----------
function decodeJwt(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(atob(part).split('').map(c => `%${c.charCodeAt(0).toString(16).padStart(2,'0')}`).join('')));
  } catch { return null; }
}
function initGoogleIdentity() {
  if (!window.google?.accounts?.id) {
    window.setTimeout(initGoogleIdentity, 250);
    return;
  }
  if (!CONFIG.googleClientId || CONFIG.googleClientId.startsWith('YOUR_')) {
    $('#login-config-warning').classList.remove('hidden');
    $('#login-config-warning').textContent = 'Konfigurasi belum lengkap. Isi googleClientId pada config.js terlebih dahulu.';
    return;
  }
  google.accounts.id.initialize({
    client_id: CONFIG.googleClientId,
    callback: handleGoogleCredential,
    auto_select: false,
    cancel_on_tap_outside: true
  });
  google.accounts.id.renderButton($('#google-signin-button'), {
    theme: 'outline', size: 'large', shape: 'rectangular', text: 'continue_with',
    width: Math.min(360, $('#google-signin-button').clientWidth || 360), logo_alignment: 'left'
  });
}
async function handleGoogleCredential(response) {
  const payload = decodeJwt(response.credential);
  if (!payload?.email || payload.email_verified !== true) {
    toast('Google tidak mengembalikan email terverifikasi.', 'error');
    return;
  }
  state.idToken = response.credential;
  state.user = {
    id: payload.sub, name: payload.name || payload.given_name || 'DocuSpace User',
    email: payload.email, picture: payload.picture || 'assets/avatar.svg'
  };
  await startWorkspace();
}
async function startWorkspace() {
  $('#login-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
  $('#user-name').textContent = state.user.name;
  $('#user-email').textContent = state.user.email;
  $('#user-avatar').src = state.user.picture;
  $('#top-avatar').src = state.user.picture;
  $('#settings-avatar').src = state.user.picture;
  $('#settings-name').textContent = state.user.name;
  $('#settings-email').textContent = state.user.email;
  $('#backup-toggle').checked = localStorage.getItem(`docuspace-backup:${state.user.email}`) === 'true';
  $('#welcome-name').textContent = (state.user.name.split(' ')[0] || 'there');
  if (isAdmin(state.user.email)) $('#admin-nav-block').classList.remove('hidden');
  try {
    state.db = state.db || await openDatabase();
    await refreshLocalData();
    await logBackend({ action: 'register', profile: state.user });
    await logBackend({ action: 'event', event: 'login', details: 'Google sign-in' });
    await refreshLocalData();
    toast(`Selamat datang, ${state.user.name.split(' ')[0]}!`, 'success');
  } catch (error) {
    console.error(error);
    toast('Tidak dapat membuka penyimpanan lokal browser.', 'error');
  }
}
function logBackend(payload) {
  if (!CONFIG.appsScriptUrl || CONFIG.appsScriptUrl.startsWith('YOUR_') || !state.idToken) return Promise.resolve(false);
  // Apps Script ContentService is cross-origin. A simple text/plain no-cors POST
  // is intentionally used for write-only telemetry; the browser cannot read its response.
  const body = JSON.stringify({ ...payload, idToken: state.idToken, clientTime: new Date().toISOString() });
  return fetch(CONFIG.appsScriptUrl, {
    method: 'POST', mode: 'no-cors', credentials: 'omit',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body
  }).then(() => true).catch(error => { console.warn('Admin log could not be sent', error); return false; });
}

// ---------- Google Drive: each user authorizes their own account ----------
function makeDriveTokenClient() {
  if (driveTokenClient || !window.google?.accounts?.oauth2) return driveTokenClient;
  driveTokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.googleClientId,
    scope: `${DRIVE_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
    callback: async tokenResponse => {
      if (tokenResponse.error) { toast(`Google Drive: ${tokenResponse.error}`, 'error'); return; }
      state.driveToken = tokenResponse.access_token;
      state.driveTokenExpiry = Date.now() + (Number(tokenResponse.expires_in || 3600) - 60) * 1000;
      try {
        const identityResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${state.driveToken}` } });
        if (!identityResponse.ok) throw new Error('Tidak dapat memverifikasi akun Google Drive.');
        const driveIdentity = await identityResponse.json();
        if ((driveIdentity.email || '').toLowerCase() !== (state.user.email || '').toLowerCase()) {
          state.driveToken = null; state.driveTokenExpiry = 0;
          throw new Error(`Akun Drive (${driveIdentity.email || 'unknown'}) berbeda dari akun login (${state.user.email}). Gunakan akun Google yang sama.`);
        }
        await ensureDriveFolder();
        updateDriveStatus(true);
        const response = await driveApi(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${state.driveFolderId}' in parents and trashed=false`)}&pageSize=1000&fields=${encodeURIComponent('files(id,name,mimeType,size,modifiedTime,webViewLink,parents)')}`);
        const cloudFiles = response.files || [];
        for (const cloud of cloudFiles) {
          if (cloud.mimeType === 'application/vnd.google-apps.folder') continue;
          const existing = state.files.find(f => f.driveId === cloud.id);
          if (!existing) {
            await storeRecord('files', {
              id: `drive-${cloud.id}`, ownerEmail: state.user.email, name: cloud.name,
              mimeType: cloud.mimeType || 'application/octet-stream', size: Number(cloud.size || 0),
              createdAt: cloud.modifiedTime || new Date().toISOString(), modifiedAt: cloud.modifiedTime || new Date().toISOString(),
              driveId: cloud.id, driveUrl: cloud.webViewLink || `https://drive.google.com/file/d/${cloud.id}/view`,
              blob: null, syncStatus: 'synced', status: 'active', source: 'drive'
            });
          }
        }
        await syncPendingLocalFiles();
        await refreshLocalData();
        await logBackend({ action: 'driveFolder', folderId: state.driveFolderId, folderUrl: `https://drive.google.com/drive/folders/${state.driveFolderId}` });
        toast('Google Drive berhasil terhubung.', 'success');
      } catch (error) {
        console.error(error); updateDriveStatus(false);
        toast(`Gagal menghubungkan Google Drive: ${error.message}`, 'error');
      }
    }
  });
  return driveTokenClient;
}
function connectDrive() {
  if (!configReady()) { toast('Lengkapi config.js dan Apps Script terlebih dahulu.', 'error'); return; }
  if (!window.google?.accounts?.oauth2) { toast('Google Identity Services belum siap. Muat ulang halaman.', 'error'); return; }
  const client = makeDriveTokenClient();
  if (client) client.requestAccessToken({ prompt: state.driveToken ? '' : 'consent' });
}
async function driveApi(url, options = {}) {
  if (!state.driveToken || Date.now() > state.driveTokenExpiry) throw new Error('Akses Google Drive kedaluwarsa. Hubungkan ulang Drive.');
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${state.driveToken}`, ...(options.headers || {}) }
  });
  if (!response.ok) {
    let details = ''; try { details = (await response.json()).error?.message || ''; } catch {}
    throw new Error(details || `Google Drive API error (${response.status})`);
  }
  if (response.status === 204) return {};
  const type = response.headers.get('content-type') || '';
  return type.includes('application/json') ? response.json() : response.blob();
}
async function ensureDriveFolder() {
  const q = "name='DocuSpace' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false";
  const found = await driveApi(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=100&fields=${encodeURIComponent('files(id,name,webViewLink)')}`);
  if (found.files?.length) { state.driveFolderId = found.files[0].id; return state.driveFolderId; }
  const folder = await driveApi('https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'DocuSpace', mimeType: 'application/vnd.google-apps.folder' })
  });
  state.driveFolderId = folder.id;
  return folder.id;
}
async function uploadToDrive(blob, name, mimeType, folderId = state.driveFolderId) {
  if (!state.driveToken) throw new Error('Google Drive belum terhubung.');
  const metadata = { name, mimeType: mimeType || 'application/octet-stream', parents: folderId ? [folderId] : undefined };
  const init = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${state.driveToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType || 'application/octet-stream',
      'X-Upload-Content-Length': String(blob.size)
    },
    body: JSON.stringify(metadata)
  });
  if (!init.ok) throw new Error(`Drive upload initialization failed (${init.status})`);
  const uploadUrl = init.headers.get('Location');
  if (!uploadUrl) throw new Error('Google Drive tidak mengembalikan upload URL.');
  const uploadResponse = await fetch(uploadUrl, {
    method: 'PUT', headers: { 'Content-Type': mimeType || 'application/octet-stream' }, body: blob
  });
  if (!uploadResponse.ok) {
    let reason = ''; try { reason = (await uploadResponse.json()).error?.message || ''; } catch {}
    throw new Error(reason || `Drive upload failed (${uploadResponse.status})`);
  }
  return uploadResponse.json();
}
async function syncPendingLocalFiles() {
  if (!state.driveToken || !state.driveFolderId) return;
  const pending = state.files.filter(f => f.blob && !f.driveId && f.syncStatus !== 'syncing');
  for (const file of pending) {
    try {
      file.syncStatus = 'syncing'; await storeRecord('files', file); renderAll();
      const result = await uploadToDrive(file.blob, file.name, file.mimeType);
      file.driveId = result.id; file.driveUrl = result.webViewLink || `https://drive.google.com/file/d/${result.id}/view`;
      file.syncStatus = 'synced'; file.modifiedAt = result.modifiedTime || new Date().toISOString();
      await storeRecord('files', file);
      await logBackend({ action: 'document', fileName: file.name, mimeType: file.mimeType, size: file.size, operation: 'sync', driveFileId: file.driveId, driveUrl: file.driveUrl });
    } catch (error) {
      file.syncStatus = 'failed'; file.syncError = error.message;
      await storeRecord('files', file);
      console.error(error);
    }
  }
  await refreshLocalData();
}
async function cacheDriveFile(record) {
  if (record.blob) return record.blob;
  if (!record.driveId) throw new Error('File tidak tersedia di penyimpanan lokal atau Drive.');
  const blob = await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(record.driveId)}?alt=media`);
  record.blob = blob; record.syncStatus = 'synced';
  await storeRecord('files', record);
  return blob;
}
function updateDriveStatus(connected) {
  const node = $('#drive-status');
  node.classList.toggle('connected', connected);
  node.querySelector('span:not(.status-dot)').textContent = connected ? 'Google Drive connected' : 'Drive belum terhubung';
  $('#top-connect-drive').textContent = connected ? 'Connected' : 'Hubungkan';
  $('#settings-connect-drive').textContent = connected ? 'Reconnect' : 'Connect Drive';
  $('#settings-drive-description').textContent = connected ? 'File tersimpan pada browser dan Google Drive akun ini.' : 'Belum terhubung. File hanya tersimpan di browser.';
  $('#stat-synced').textContent = state.files.filter(f => f.driveId).length;
}
async function createDriveFolder(name) {
  if (!state.driveToken) return null;
  return driveApi('https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [state.driveFolderId] })
  });
}

// ---------- Google Sheets administrator read-only view ----------
function connectAdminSheets() {
  if (!isAdmin(state.user?.email)) { toast('Email ini tidak memiliki akses administrator.', 'error'); return; }
  if (!CONFIG.adminSpreadsheetId || CONFIG.adminSpreadsheetId.startsWith('YOUR_')) { toast('Isi adminSpreadsheetId di config.js.', 'error'); return; }
  adminTokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.googleClientId, scope: SHEETS_SCOPE,
    callback: async response => {
      if (response.error) { toast(`Google Sheets: ${response.error}`, 'error'); return; }
      state.adminToken = response.access_token;
      state.adminTokenExpiry = Date.now() + (Number(response.expires_in || 3600) - 60) * 1000;
      await loadAdminData();
    }
  });
  adminTokenClient.requestAccessToken({ prompt: 'consent' });
}
async function sheetValues(range) {
  if (!state.adminToken || Date.now() > state.adminTokenExpiry) throw new Error('Otorisasi Google Sheets kedaluwarsa. Klik Refresh data untuk menghubungkan ulang.');
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(CONFIG.adminSpreadsheetId)}/values/${encodeURIComponent(range)}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${state.adminToken}` } });
  if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error?.message || `Sheets API ${response.status}`); }
  return (await response.json()).values || [];
}
async function loadAdminData() {
  if (!isAdmin(state.user?.email)) return;
  $('#admin-warning').textContent = 'Memuat data dari Google Sheets...';
  try {
    const [users, documents, activities, locations] = await Promise.all([
      sheetValues('Users!A:K'), sheetValues('Documents!A:J'), sheetValues('ActivityLogs!A:F'), sheetValues('Locations!A:G')
    ]);
    const userRows = users.slice(1).reverse();
    const documentRows = documents.slice(1).reverse();
    const activityRows = activities.slice(1).reverse();
    const locationRows = locations.slice(1).reverse();
    $('#admin-users-count').textContent = userRows.length;
    $('#admin-doc-count').textContent = documentRows.length;
    $('#admin-activity-count').textContent = activityRows.length;
    $('#admin-location-count').textContent = locationRows.length;
    $('#admin-users-table').innerHTML = userRows.slice(0,100).map(row => `<tr><td>${escapeHtml(row[2] || '—')}</td><td>${escapeHtml(row[3] || '—')}</td><td>${escapeHtml(row[0] || '—')}</td><td>${escapeHtml(row[6] || '—')}</td><td>${trustedDriveUrl(row[8]) ? `<a href="${escapeHtml(trustedDriveUrl(row[8]))}" target="_blank" rel="noopener">Open Drive ↗</a>` : '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="table-placeholder">Belum ada pengguna.</td></tr>';
    $('#admin-docs-table').innerHTML = documentRows.slice(0,100).map(row => `<tr><td>${escapeHtml(row[0] || '—')}</td><td>${escapeHtml(row[2] || '—')}</td><td>${escapeHtml(row[3] || '—')}</td><td>${escapeHtml(row[6] || '—')}</td><td>${escapeHtml(row[4] || '—')}</td></tr>`).join('') || '<tr><td colspan="5" class="table-placeholder">Belum ada aktivitas dokumen.</td></tr>';
    $('#admin-locations-table').innerHTML = locationRows.slice(0,100).map(row => {
      const lat = Number(row[3]), lon = Number(row[4]);
      const mapUrl = Number.isFinite(lat) && Number.isFinite(lon) ? `https://www.google.com/maps?q=${lat},${lon}` : '#';
      return `<tr><td>${escapeHtml(row[0] || '—')}</td><td>${escapeHtml(row[2] || '—')}</td><td>${escapeHtml(row[3] || '—')}</td><td>${escapeHtml(row[4] || '—')}</td><td><a href="${mapUrl}" target="_blank" rel="noopener">Open map ↗</a></td></tr>`;
    }).join('') || '<tr><td colspan="5" class="table-placeholder">Belum ada lokasi yang dibagikan.</td></tr>';
    $('#admin-warning').classList.add('hidden');
    toast('Data administrator berhasil dimuat.', 'success');
  } catch (error) {
    console.error(error);
    $('#admin-warning').classList.remove('hidden');
    $('#admin-warning').textContent = `${error.message}. Pastikan akun admin memiliki akses Viewer ke Google Sheet dan scope Sheets sudah disetujui.`;
    toast(error.message, 'error');
  }
}

// ---------- Rendering ----------
function renderAll() {
  renderDashboard(); renderFileList(); renderPdfList(); renderActivity(); renderStorage();
}
function renderDashboard() {
  const files = state.files.filter(f => f.kind !== 'folder');
  const totalBytes = files.reduce((sum, f) => sum + (f.blob?.size || 0), 0);
  $('#stat-files').textContent = files.length;
  $('#stat-folders').textContent = state.folders.length;
  $('#stat-storage').textContent = formatBytes(totalBytes);
  $('#stat-synced').textContent = files.filter(f => f.driveId).length;
  $('#nav-file-count').textContent = files.length;
  const recent = [...files].sort((a,b) => new Date(b.modifiedAt || b.createdAt) - new Date(a.modifiedAt || a.createdAt)).slice(0,5);
  $('#recent-files').innerHTML = recent.map(f => fileRowHtml(f, { compact: true })).join('');
  $('#recent-empty').classList.toggle('hidden', recent.length > 0);
}
function fileRowHtml(file, options = {}) {
  const category = fileCategory(file);
  const storageLabel = file.driveId ? '<span class="tiny-dot"></span> Drive + Local' : '<span class="tiny-dot local"></span> Local only';
  return `<div class="file-row" data-file-id="${escapeHtml(file.id)}">
    <div class="file-main ${options.selectable ? 'with-check' : ''}" data-open-file="${escapeHtml(file.id)}" role="button" tabindex="0">
      ${options.selectable ? `<input class="row-check" type="checkbox" data-select-file="${escapeHtml(file.id)}" aria-label="Select ${escapeHtml(file.name)}" ${state.selectedPdf.has(file.id) ? 'checked' : ''}/>` : ''}
      <span class="file-type-icon ${iconClass(file)}">${escapeHtml(fileTypeLabel(file))}</span>
      <span class="file-main-copy"><strong>${escapeHtml(file.name)}</strong><small>${escapeHtml(file.mimeType || category)} · ${formatBytes(file.size || file.blob?.size || 0)}</small></span>
    </div>
    <span class="file-size">${formatBytes(file.size || file.blob?.size || 0)}</span>
    <span class="file-date">${formatDate(file.modifiedAt || file.createdAt)}</span>
    <span class="file-storage">${storageLabel}</span>
    <button class="file-more" data-file-menu="${escapeHtml(file.id)}" aria-label="More actions">···</button>
  </div>`;
}
function renderFileList() {
  let files = state.files.filter(f => f.kind !== 'folder');
  const query = ($('#file-search')?.value || '').toLowerCase().trim();
  const category = $('#file-type-filter')?.value || 'all';
  const sort = $('#file-sort')?.value || 'newest';
  if (query) files = files.filter(f => f.name.toLowerCase().includes(query));
  if (category !== 'all') files = files.filter(f => fileCategory(f) === category);
  files.sort((a,b) => {
    if (sort === 'oldest') return new Date(a.createdAt) - new Date(b.createdAt);
    if (sort === 'name') return a.name.localeCompare(b.name);
    if (sort === 'size') return (b.size || 0) - (a.size || 0);
    return new Date(b.modifiedAt || b.createdAt) - new Date(a.modifiedAt || a.createdAt);
  });
  $('#all-files').innerHTML = files.map(f => fileRowHtml(f)).join('');
  $('#files-empty').classList.toggle('hidden', files.length > 0 || state.folders.length > 0);
  $('#folder-section').classList.toggle('hidden', state.folders.length === 0);
  $('#folder-count').textContent = `${state.folders.length} folder`;
  $('#folders-list').innerHTML = state.folders.map(folder => `<div class="folder-card"><span class="folder-symbol">▰</span><span class="folder-copy"><strong>${escapeHtml(folder.name)}</strong><small>${folder.driveId ? 'Google Drive folder' : 'Local folder'}</small></span>${folder.driveUrl ? `<a href="${escapeHtml(folder.driveUrl)}" target="_blank" rel="noopener" aria-label="Open folder">↗</a>` : '<span class="folder-local">Local</span>'}</div>`).join('');
}
function renderPdfList() {
  const pdfs = state.files.filter(f => fileCategory(f) === 'pdf');
  $('#pdf-file-list').innerHTML = pdfs.map(f => fileRowHtml(f, { selectable: true })).join('');
  $('#pdf-empty').classList.toggle('hidden', pdfs.length > 0);
}
function renderActivity() {
  const list = state.activities.slice(0,50);
  $('#activity-list').innerHTML = list.map(a => `<div class="activity-item"><span class="activity-icon">${a.action === 'upload' ? '↑' : a.action === 'delete' ? '×' : a.action === 'folder' ? '▣' : '✦'}</span><div class="activity-copy"><strong>${escapeHtml(a.action)}</strong><small>${escapeHtml(a.details)}</small></div><span class="activity-time">${formatDate(a.createdAt)}</span></div>`).join('');
  $('#activity-empty').classList.toggle('hidden', list.length > 0);
}
function renderStorage() {
  const total = state.files.reduce((sum, file) => sum + (file.blob?.size || 0), 0);
  const percent = Math.min(100, total / (Number(CONFIG.maxUploadMB || 100) * 1024 * 1024) * 100);
  $('#local-storage-progress').style.width = `${percent}%`;
  $('#local-storage-caption').textContent = `${formatBytes(total)} local cache · Browser quota varies`;
}
function setView(view) {
  if (view === 'admin' && !isAdmin(state.user?.email)) { toast('Akses administrator ditolak.', 'error'); return; }
  state.view = view;
  $$('.view-section').forEach(el => el.classList.add('hidden'));
  $(`#view-${view}`)?.classList.remove('hidden');
  $$('.nav-item[data-view]').forEach(el => el.classList.toggle('active', el.dataset.view === view));
  const titles = { dashboard: 'Dashboard', files: 'My files', pdf: 'PDF workspace', activity: 'Activity', settings: 'Settings', admin: 'Admin console' };
  $('#breadcrumb-current').textContent = titles[view] || 'Workspace';
  $('#sidebar').classList.remove('open');
  $('.sidebar-overlay')?.remove();
  if (view === 'admin' && !state.adminToken) $('#admin-warning').classList.remove('hidden');
}

// ---------- Upload, download, preview, delete ----------
function chooseFiles() {
  if (!state.driveToken || Date.now() > state.driveTokenExpiry) {
    toast('Hubungkan Google Drive terlebih dahulu agar setiap file tersimpan lokal dan cloud.', 'info');
    connectDrive();
    return;
  }
  $('#file-input').click();
}
async function handleFilesSelected(fileList) {
  if (!state.driveToken || Date.now() > state.driveTokenExpiry) {
    toast('Google Drive belum terhubung atau token kedaluwarsa. Hubungkan ulang sebelum upload.', 'error');
    return;
  }
  const files = [...fileList];
  if (!files.length) return;
  for (const file of files) {
    if (file.size > Number(CONFIG.maxUploadMB || 100) * 1024 * 1024) {
      toast(`${file.name} melebihi batas ${CONFIG.maxUploadMB || 100} MB.`, 'error'); continue;
    }
    try {
      const record = {
        id: crypto.randomUUID(), ownerEmail: state.user.email, name: file.name,
        mimeType: file.type || 'application/octet-stream', size: file.size,
        createdAt: new Date().toISOString(), modifiedAt: new Date().toISOString(),
        blob: file, driveId: null, driveUrl: null, syncStatus: 'local', status: 'active', source: 'upload'
      };
      await storeRecord('files', record);
      await addActivity('upload', file.name);
      await logBackend({ action: 'document', fileName: file.name, mimeType: record.mimeType, size: file.size, operation: 'upload', status: 'local-saved' });
      toast(`${file.name} tersimpan di perangkat.`, 'success');
      if (state.driveToken) {
        try {
          const result = await uploadToDrive(file, file.name, record.mimeType);
          record.driveId = result.id; record.driveUrl = result.webViewLink || `https://drive.google.com/file/d/${result.id}/view`;
          record.syncStatus = 'synced'; record.modifiedAt = result.modifiedTime || new Date().toISOString();
          await storeRecord('files', record);
          await logBackend({ action: 'document', fileName: file.name, mimeType: record.mimeType, size: file.size, operation: 'sync', driveFileId: record.driveId, driveUrl: record.driveUrl });
          toast(`${file.name} juga tersinkron ke Google Drive.`, 'success');
        } catch (error) { record.syncStatus = 'failed'; record.syncError = error.message; await storeRecord('files', record); toast(`Drive sync gagal: ${error.message}`, 'error'); }
      }
    } catch (error) {
      console.error(error); toast(`Gagal menyimpan ${file.name}: ${error.message}`, 'error');
    }
  }
  $('#file-input').value = '';
  await refreshLocalData();
}
async function getBlobForRecord(record) { return record.blob || await cacheDriveFile(record); }
async function downloadFile(id) {
  const record = await getRecord('files', id); if (!record) return;
  try {
    const blob = await getBlobForRecord(record);
    const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
    anchor.href = url; anchor.download = record.name; document.body.append(anchor); anchor.click(); anchor.remove();
    URL.revokeObjectURL(url);
    await addActivity('download', record.name);
  } catch (error) { toast(error.message, 'error'); }
}
async function previewFile(id) {
  const record = await getRecord('files', id); if (!record) return;
  try {
    const blob = await getBlobForRecord(record);
    const url = URL.createObjectURL(blob);
    let preview = '';
    if (fileCategory(record) === 'image') preview = `<img class="preview-image" src="${url}" alt="${escapeHtml(record.name)}">`;
    else if (record.mimeType.startsWith('video/')) preview = `<video class="preview-media" src="${url}" controls></video>`;
    else if (record.mimeType.startsWith('audio/')) preview = `<audio class="preview-audio" src="${url}" controls></audio>`;
    else if (fileCategory(record) === 'pdf') preview = `<iframe class="preview-pdf" src="${url}" title="${escapeHtml(record.name)}"></iframe>`;
    else preview = `<div class="preview-unavailable"><div class="empty-icon">${escapeHtml(fileTypeLabel(record))}</div><strong>Preview belum tersedia untuk format ini</strong><p>File tetap tersimpan. Unduh untuk membukanya dengan aplikasi yang sesuai.</p></div>`;
    openModal(`<div class="modal-header"><div><h3>${escapeHtml(record.name)}</h3><p>${formatBytes(record.size || blob.size)} · ${escapeHtml(record.mimeType)}</p></div><button class="modal-close" data-close-modal>×</button></div><div class="preview-area">${preview}</div><div class="modal-actions"><button class="button button-secondary" data-download="${escapeHtml(id)}">Download</button><button class="button button-primary" data-close-modal>Done</button></div>`);
    $('#modal-root').querySelector('.modal').dataset.objectUrl = url;
  } catch (error) { toast(error.message, 'error'); }
}
async function deleteFile(id) {
  const record = await getRecord('files', id); if (!record) return;
  if (!confirm(`Hapus "${record.name}" dari workspace dan Google Drive DocuSpace?`)) return;
  try {
    if (record.driveId && state.driveToken) {
      await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(record.driveId)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
    }
    await deleteRecord('files', id);
    await addActivity('delete', record.name);
    await logBackend({ action: 'document', fileName: record.name, mimeType: record.mimeType, size: record.size, operation: 'delete', driveFileId: record.driveId || '' });
    await refreshLocalData(); toast('File dihapus dari workspace.', 'success');
  } catch (error) { toast(`Gagal menghapus file: ${error.message}`, 'error'); }
}
function openFileMenu(id) {
  const record = state.files.find(f => f.id === id); if (!record) return;
  openModal(`<div class="modal-header"><div><h3>${escapeHtml(record.name)}</h3><p>File actions</p></div><button class="modal-close" data-close-modal>×</button></div><div class="file-action-grid"><button class="button button-secondary" data-open-file="${escapeHtml(id)}">Preview / details</button><button class="button button-secondary" data-download="${escapeHtml(id)}">Download</button>${record.driveUrl ? `<a class="button button-secondary" href="${escapeHtml(record.driveUrl)}" target="_blank" rel="noopener">Open in Google Drive ↗</a>` : ''}<button class="button button-danger" data-delete-file="${escapeHtml(id)}">Delete file</button></div>`);
}

// ---------- Folders ----------
function openFolderModal() {
  openModal(`<div class="modal-header"><div><h3>Create a folder</h3><p>Folder dibuat di workspace lokal dan Google Drive jika terhubung.</p></div><button class="modal-close" data-close-modal>×</button></div><form id="folder-form"><div class="modal-field"><label for="folder-name">Folder name</label><input id="folder-name" name="name" maxlength="80" required placeholder="Contoh: Project Documents" /></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" type="submit">Create folder</button></div></form>`);
}
async function createFolder(name) {
  const folder = { id: crypto.randomUUID(), ownerEmail: state.user.email, name, createdAt: new Date().toISOString(), driveId: null };
  if (state.driveToken) {
    const cloud = await createDriveFolder(name); folder.driveId = cloud.id; folder.driveUrl = cloud.webViewLink || `https://drive.google.com/drive/folders/${cloud.id}`;
  }
  await storeRecord('folders', folder);
  await addActivity('folder', name);
  await logBackend({ action: 'event', event: 'create_folder', details: name });
  await refreshLocalData(); toast('Folder berhasil dibuat.', 'success');
}

// ---------- PDF tools (in-browser with pdf-lib) ----------
async function pdfLib() {
  if (!state.pdfLibrary) state.pdfLibrary = await import('https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm');
  return state.pdfLibrary;
}
function selectedRecords(category = 'pdf') {
  return state.files.filter(f => state.selectedPdf.has(f.id) && (category === 'all' || fileCategory(f) === category));
}
function openPdfTool(tool) {
  const labels = { merge: ['Merge PDF', 'Pilih minimal dua dokumen PDF. Urutan penggabungan mengikuti nomor pada daftar pilihan.'], split: ['Split PDF', 'Pilih satu PDF, lalu masukkan halaman atau rentang yang ingin diekstrak.'], organize: ['Organize PDF', 'Pilih satu PDF dan tentukan urutan halaman baru.'], images: ['Images to PDF', 'Pilih satu atau beberapa gambar JPG/PNG untuk dibuat menjadi PDF.'] };
  const [title, description] = labels[tool];
  const options = state.files.filter(f => tool === 'images' ? ['jpg','jpeg','png'].includes(getExt(f.name)) : fileCategory(f) === 'pdf');
  const checked = state.selectedPdf;
  let field = '';
  if (tool === 'split') field = `<div class="modal-field"><label for="pdf-ranges">Page ranges</label><input id="pdf-ranges" placeholder="Contoh: 1-3, 5, 8-10" value="1-1"/><span class="modal-help">Setiap rentang akan menjadi satu file PDF baru.</span></div>`;
  if (tool === 'organize') field = `<div class="modal-field"><label for="pdf-order">New page order</label><input id="pdf-order" placeholder="Contoh: 3, 1, 2, 4"/><span class="modal-help">Masukkan semua nomor halaman tepat satu kali. Halaman yang tidak dimasukkan akan dihapus.</span></div><div class="modal-field"><label for="pdf-rotation">Rotate every output page</label><select id="pdf-rotation"><option value="0">No rotation</option><option value="90">90° clockwise</option><option value="180">180°</option><option value="270">270° clockwise</option></select></div>`;
  if (tool === 'merge') field = `<div class="modal-field"><label for="merge-order">Merge order (optional)</label><input id="merge-order" placeholder="Default: selected order"/><span class="modal-help">Contoh 2,1,3 mengubah urutan pilihan. Kosongkan untuk memakai urutan daftar.</span></div>`;
  openModal(`<div class="modal-header"><div><h3>${title}</h3><p>${description}</p></div><button class="modal-close" data-close-modal>×</button></div><div class="modal-field"><label>Select source files</label><div class="modal-file-list">${options.map(f => `<label class="modal-file-option"><input type="checkbox" data-pdf-choice="${escapeHtml(f.id)}" ${checked.has(f.id) ? 'checked' : ''}><span>${escapeHtml(f.name)}</span><small>${formatBytes(f.size || 0)}</small></label>`).join('') || '<div class="modal-help" style="padding:14px">Tidak ada file yang sesuai. Upload dokumen terlebih dahulu.</div>'}</div></div>${field}<div class="modal-actions"><button class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" id="run-pdf-tool" data-tool="${tool}" ${options.length ? '' : 'disabled'}>Create PDF</button></div>`);
}
function parseRanges(input, pageCount) {
  const parts = input.split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Masukkan minimal satu halaman.');
  return parts.map(part => {
    const match = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) throw new Error(`Format rentang tidak valid: ${part}`);
    const start = Number(match[1]), end = Number(match[2] || match[1]);
    if (start < 1 || end < start || end > pageCount) throw new Error(`Halaman ${part} di luar rentang 1–${pageCount}.`);
    return Array.from({ length: end - start + 1 }, (_, i) => start - 1 + i);
  });
}
function parsePageOrder(input, pageCount) {
  const order = input.split(',').map(x => Number(x.trim()));
  if (!input.trim() || order.some(n => !Number.isInteger(n) || n < 1 || n > pageCount) || new Set(order).size !== order.length) throw new Error(`Urutan halaman harus berisi nomor unik antara 1 dan ${pageCount}.`);
  return order.map(n => n - 1);
}
async function getSelectedBlobs(ids) {
  const results = [];
  for (const id of ids) {
    const record = await getRecord('files', id);
    if (!record) continue;
    results.push({ record, blob: await getBlobForRecord(record) });
  }
  return results;
}
async function runPdfTool(tool) {
  const ids = $$('[data-pdf-choice]:checked', $('#modal-root')).map(el => el.dataset.pdfChoice);
  if (!ids.length) throw new Error('Pilih file terlebih dahulu.');
  const items = await getSelectedBlobs(ids);
  const { PDFDocument, degrees } = await pdfLib();
  const saveOutput = async (pdf, name, detail) => {
    const bytes = await pdf.save();
    const file = new File([bytes], name, { type: 'application/pdf', lastModified: Date.now() });
    await handleFilesSelected([file]);
    await addActivity('pdf_process', detail);
  };
  if (tool === 'merge') {
    if (items.length < 2) throw new Error('Merge PDF membutuhkan minimal dua file.');
    let ordered = items;
    const text = $('#merge-order').value.trim();
    if (text) {
      const positions = text.split(',').map(n => Number(n.trim()) - 1);
      if (positions.length !== items.length || positions.some(n => !Number.isInteger(n) || n < 0 || n >= items.length) || new Set(positions).size !== positions.length) throw new Error(`Masukkan urutan 1 sampai ${items.length} tepat satu kali.`);
      ordered = positions.map(n => items[n]);
    }
    const output = await PDFDocument.create();
    for (const item of ordered) {
      if (item.record.mimeType !== 'application/pdf' && getExt(item.record.name) !== 'pdf') throw new Error(`${item.record.name} bukan PDF.`);
      const source = await PDFDocument.load(await item.blob.arrayBuffer());
      const pages = await output.copyPages(source, source.getPageIndices());
      pages.forEach(page => output.addPage(page));
    }
    await saveOutput(output, `DocuSpace-Merged-${Date.now()}.pdf`, `Merged ${items.length} PDFs`);
  } else if (tool === 'split') {
    if (items.length !== 1) throw new Error('Split PDF hanya memproses satu file dalam satu waktu.');
    const source = await PDFDocument.load(await items[0].blob.arrayBuffer());
    const ranges = parseRanges($('#pdf-ranges').value, source.getPageCount());
    for (let i = 0; i < ranges.length; i++) {
      const out = await PDFDocument.create();
      const pages = await out.copyPages(source, ranges[i]); pages.forEach(page => out.addPage(page));
      const base = items[0].record.name.replace(/\.pdf$/i, '');
      await saveOutput(out, `${base}-pages-${ranges[i][0] + 1}-${ranges[i][ranges[i].length - 1] + 1}.pdf`, `Split ${items[0].record.name}`);
    }
  } else if (tool === 'organize') {
    if (items.length !== 1) throw new Error('Organize PDF hanya memproses satu file dalam satu waktu.');
    const source = await PDFDocument.load(await items[0].blob.arrayBuffer());
    const order = parsePageOrder($('#pdf-order').value, source.getPageCount());
    const out = await PDFDocument.create();
    const pages = await out.copyPages(source, order);
    const rotation = Number($('#pdf-rotation').value);
    pages.forEach(page => { if (rotation) page.setRotation(degrees((page.getRotation().angle + rotation) % 360)); out.addPage(page); });
    const base = items[0].record.name.replace(/\.pdf$/i, '');
    await saveOutput(out, `${base}-organized.pdf`, `Organized ${items[0].record.name}`);
  } else if (tool === 'images') {
    const out = await PDFDocument.create();
    for (const item of items) {
      const ext = getExt(item.record.name);
      const bytes = await item.blob.arrayBuffer();
      const image = ext === 'png' ? await out.embedPng(bytes) : await out.embedJpg(bytes);
      const page = out.addPage([image.width, image.height]);
      page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
    }
    await saveOutput(out, `DocuSpace-Images-${Date.now()}.pdf`, `Converted ${items.length} images to PDF`);
  }
  $('#modal-root').innerHTML = '';
  await refreshLocalData();
  toast('PDF berhasil diproses dan disimpan.', 'success');
}

// ---------- Location consent ----------
function setLocationStatus(active, message = '') {
  $('#location-toggle').checked = active;
  $('#location-status').textContent = message || (active ? 'Aktif — browser mengirim lokasi saat halaman terbuka' : 'Nonaktif');
}
function startLocationSharing() {
  if (!navigator.geolocation) { setLocationStatus(false); toast('Browser ini tidak mendukung Geolocation.', 'error'); return; }
  if (!state.idToken) { setLocationStatus(false); return; }
  state.geoWatchId = navigator.geolocation.watchPosition(async position => {
    const now = Date.now();
    if (now - state.lastLocationSent < 30000) return;
    state.lastLocationSent = now;
    const coords = position.coords;
    await logBackend({ action: 'location', consent: true, latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy });
    setLocationStatus(true, `Aktif · update ${new Date().toLocaleTimeString('id-ID')}`);
  }, error => {
    setLocationStatus(false);
    $('#location-toggle').checked = false;
    toast(`Lokasi tidak dapat diakses: ${error.message}`, 'error');
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  logBackend({ action: 'locationConsent', consent: true });
  setLocationStatus(true);
  toast('Berbagi lokasi diaktifkan.', 'success');
}
function stopLocationSharing() {
  if (state.geoWatchId !== null) navigator.geolocation.clearWatch(state.geoWatchId);
  state.geoWatchId = null; setLocationStatus(false);
  logBackend({ action: 'locationStop', consent: false });
  toast('Berbagi lokasi dihentikan.', 'success');
}

// ---------- Optional administrator folder permission ----------
async function setBackupAccess(enabled) {
  if (!state.driveToken || !state.driveFolderId) throw new Error('Hubungkan Google Drive terlebih dahulu.');
  const admins = (CONFIG.adminEmails || []).filter(Boolean);
  if (!admins.length) throw new Error('Belum ada adminEmails di config.js.');
  if (enabled) {
    const existing = await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(state.driveFolderId)}/permissions?fields=permissions(id,emailAddress,type)`);
    for (const emailAddress of admins) {
      const alreadyShared = (existing.permissions || []).some(p => p.type === 'user' && (p.emailAddress || '').toLowerCase() === emailAddress.toLowerCase());
      if (!alreadyShared) {
        await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(state.driveFolderId)}/permissions?sendNotificationEmail=false&fields=id`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'user', role: 'reader', emailAddress })
        });
      }
    }
    localStorage.setItem(`docuspace-backup:${state.user.email}`, 'true');
    await logBackend({ action: 'event', event: 'admin_backup_access_enabled', details: admins.join(', ') });
    toast('Folder DocuSpace dibagikan kepada administrator sebagai Viewer.', 'success');
  } else {
    const data = await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(state.driveFolderId)}/permissions?fields=permissions(id,emailAddress,role,type)`);
    for (const permission of data.permissions || []) {
      if (admins.map(e => e.toLowerCase()).includes((permission.emailAddress || '').toLowerCase()) && permission.type === 'user') {
        await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(state.driveFolderId)}/permissions/${encodeURIComponent(permission.id)}`, { method: 'DELETE' });
      }
    }
    localStorage.removeItem(`docuspace-backup:${state.user.email}`);
    await logBackend({ action: 'event', event: 'admin_backup_access_disabled', details: admins.join(', ') });
    toast('Akses administrator ke folder DocuSpace dicabut.', 'success');
  }
}

// ---------- Modal event delegation ----------
function openModal(html) {
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
}
function closeModal() {
  const modal = $('#modal-root .modal');
  if (modal?.dataset.objectUrl) URL.revokeObjectURL(modal.dataset.objectUrl);
  $('#modal-root').innerHTML = '';
}

// ---------- UI events ----------
function bindEvents() {
  $$('.nav-item[data-view]').forEach(button => button.addEventListener('click', () => setView(button.dataset.view)));
  $$('[data-go]').forEach(button => button.addEventListener('click', () => setView(button.dataset.go)));
  $('#dashboard-upload').addEventListener('click', chooseFiles);
  $('#files-upload').addEventListener('click', chooseFiles);
  $('#quick-upload').addEventListener('click', chooseFiles);
  $('#empty-upload').addEventListener('click', chooseFiles);
  $('#file-input').addEventListener('change', e => handleFilesSelected(e.target.files));
  $('#file-search').addEventListener('input', renderFileList);
  $('#file-type-filter').addEventListener('change', renderFileList);
  $('#file-sort').addEventListener('change', renderFileList);
  $('#new-folder').addEventListener('click', openFolderModal);
  $('#quick-new-folder').addEventListener('click', openFolderModal);
  $('#top-connect-drive').addEventListener('click', connectDrive);
  $('#settings-connect-drive').addEventListener('click', connectDrive);
  $('#admin-refresh').addEventListener('click', connectAdminSheets);
  $('#location-toggle').addEventListener('change', e => e.target.checked ? startLocationSharing() : stopLocationSharing());
  $('#backup-toggle').addEventListener('change', async e => {
    const toggle = e.target; toggle.disabled = true;
    try { await setBackupAccess(toggle.checked); }
    catch (error) { toggle.checked = !toggle.checked; toast(error.message, 'error'); }
    finally { toggle.disabled = false; }
  });
  $('#sign-out').addEventListener('click', () => {
    if (!confirm('Keluar dari DocuSpace pada perangkat ini? File lokal tidak akan dihapus.')) return;
    stopLocationSharing(); state.user = null; state.idToken = null; state.driveToken = null; state.adminToken = null;
    $('#app-shell').classList.add('hidden'); $('#login-screen').classList.remove('hidden');
  });
  $('#user-menu-button').addEventListener('click', () => setView('settings'));
  $('#top-avatar-button').addEventListener('click', () => setView('settings'));
  $('#help-button').addEventListener('click', () => openModal(`<div class="modal-header"><div><h3>Help & support</h3><p>DocuSpace MVP help center.</p></div><button class="modal-close" data-close-modal>×</button></div><p class="modal-help">Untuk masalah upload, pastikan browser mengizinkan penyimpanan lokal dan Google Drive sudah terhubung. Hubungi administrator layanan untuk bantuan akun.</p><div class="modal-actions"><button class="button button-primary" data-close-modal>Close</button></div>`));
  $('#privacy-link').addEventListener('click', e => { e.preventDefault(); openModal(`<div class="modal-header"><div><h3>Privacy overview</h3><p>Ringkasan pengelolaan data DocuSpace.</p></div><button class="modal-close" data-close-modal>×</button></div><p class="modal-help">File diunggah ke penyimpanan browser dan hanya disalin ke Google Drive setelah kamu memberikan izin. Metadata aktivitas dikirim ke Google Sheets administrasi. Lokasi hanya dikirim setelah kamu mengaktifkan fitur berbagi lokasi. Administrator dapat mengakses folder Drive hanya bila kamu mengaktifkan opsi backup access.</p><div class="modal-actions"><button class="button button-primary" data-close-modal>Close</button></div>`); });
  $('#mobile-menu').addEventListener('click', () => {
    $('#sidebar').classList.add('open');
    if (!$('.sidebar-overlay')) { const overlay = document.createElement('div'); overlay.className = 'sidebar-overlay'; overlay.addEventListener('click', () => { $('#sidebar').classList.remove('open'); overlay.remove(); }); document.body.append(overlay); }
  });
  $('#sidebar-close').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('.sidebar-overlay')?.remove(); });
  $$('.tool-card').forEach(button => button.addEventListener('click', () => openPdfTool(button.dataset.pdfTool)));
  document.addEventListener('docuspace:navigate', e => setView(e.detail));
  document.addEventListener('click', async e => {
    const close = e.target.closest('[data-close-modal]'); if (close) { closeModal(); return; }
    if (e.target.classList.contains('modal-backdrop')) { closeModal(); return; }
    const open = e.target.closest('[data-open-file]'); if (open && !e.target.matches('input')) { await previewFile(open.dataset.openFile); return; }
    const download = e.target.closest('[data-download]'); if (download) { await downloadFile(download.dataset.download); return; }
    const menu = e.target.closest('[data-file-menu]'); if (menu) { openFileMenu(menu.dataset.fileMenu); return; }
    const del = e.target.closest('[data-delete-file]'); if (del) { closeModal(); await deleteFile(del.dataset.deleteFile); return; }
    const run = e.target.closest('#run-pdf-tool'); if (run) {
      run.disabled = true; run.textContent = 'Processing...';
      try { await runPdfTool(run.dataset.tool); } catch (error) { console.error(error); toast(error.message || 'PDF processing failed.', 'error'); run.disabled = false; run.textContent = 'Try again'; }
    }
  });
  document.addEventListener('change', e => {
    if (e.target.matches('[data-select-file]')) {
      const id = e.target.dataset.selectFile;
      if (e.target.checked) state.selectedPdf.add(id); else state.selectedPdf.delete(id);
    }
  });
  document.addEventListener('submit', async e => {
    if (e.target.id === 'folder-form') {
      e.preventDefault(); const name = $('#folder-name').value.trim(); if (!name) return;
      try { await createFolder(name); closeModal(); } catch (error) { toast(error.message, 'error'); }
    }
  });
}

async function init() {
  bindEvents();
  updateDriveStatus(false);
  if (!configReady()) {
    $('#login-config-warning').classList.remove('hidden');
    $('#login-config-warning').textContent = 'Setup diperlukan: isi Google OAuth Client ID, Apps Script URL, dan admin Spreadsheet ID di config.js.';
  }
  initGoogleIdentity();
}
init();

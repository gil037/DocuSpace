# Panduan Instalasi DocuSpace

Panduan ini menjelaskan cara mengaktifkan starter DocuSpace sebelum di-host di GitHub Pages.

## 1. Siapkan Google Cloud

1. Buka Google Cloud Console dan buat project baru.
2. Aktifkan **Google Drive API** dan **Google Sheets API**.
3. Konfigurasikan OAuth consent screen (nama aplikasi, email support, dan email developer).
4. Buat OAuth Client ID dengan tipe **Web application**.
5. Pada Authorized JavaScript origins, masukkan origin GitHub Pages, misalnya `https://username.github.io`. Untuk uji lokal, tambahkan `http://localhost:8080`.
6. Simpan OAuth Client ID. Jangan memasukkan Client Secret ke file frontend.

Aplikasi meminta scope `drive.file` yang membatasi akses ke file yang dibuat/dipakai aplikasi, bukan seluruh isi Google Drive pengguna.

## 2. Siapkan Google Sheets dan Apps Script

1. Buka Google Apps Script, lalu buat project baru bernama `DocuSpace Admin API`.
2. Salin seluruh kode dari `apps-script/Code.gs` ke file `Code.gs` di editor Apps Script.
3. Buka **Project Settings → Script Properties**, lalu tambahkan:
   - `GOOGLE_CLIENT_ID`: OAuth Client ID dari langkah 1.
4. Pilih fungsi `initializeDocuSpace`, lalu klik **Run**. Setujui izin untuk membuat Google Spreadsheet.
5. Setelah selesai, buka **Execution log** untuk melihat URL spreadsheet. ID spreadsheet ada di antara `/d/` dan `/edit` pada URL.
6. Bagikan spreadsheet kepada setiap akun admin dengan hak akses minimal **Viewer**.
7. Pilih **Deploy → New deployment → Web app**.
8. Atur **Execute as: Me** dan **Who has access: Anyone**, lalu Deploy.
9. Salin URL deployment yang berakhiran `/exec`.

Apps Script menerima event dari website, tetapi memverifikasi Google ID token terlebih dahulu. Spreadsheet dimiliki akun yang membuat Apps Script. Jangan membagikan spreadsheet kepada publik.

## 3. Isi konfigurasi frontend

Buka `config.js`, lalu ganti seluruh placeholder:

```js
window.DOCUSPACE_CONFIG = {
  googleClientId: "CLIENT_ID_DARI_GOOGLE_CLOUD",
  appsScriptUrl: "URL_WEB_APP_APPS_SCRIPT_BERAKHIR_EXEC",
  adminSpreadsheetId: "ID_GOOGLE_SHEET_ADMIN",
  adminEmails: ["admin@contoh.com"],
  maxUploadMB: 100
};
```

`adminEmails` adalah daftar email yang boleh melihat menu admin. Setiap admin juga harus diberi akses Viewer ke Google Spreadsheet.

## 4. Upload ke GitHub Pages

1. Buat repository GitHub, misalnya `docuspace`.
2. Upload seluruh isi folder proyek ini ke root repository. Pastikan `index.html`, `app.js`, `styles.css`, `config.js`, dan folder `assets` berada di root.
3. Buka **Repository → Settings → Pages**.
4. Pilih **Deploy from a branch**, branch `main`, folder `/ (root)`, lalu Save.
5. Tunggu GitHub Pages menerbitkan website dan buka URL HTTPS yang diberikan.
6. Pastikan origin website sama persis dengan Authorized JavaScript origins pada Google Cloud.

GitHub Pages hanya meng-host frontend. Google Apps Script bertindak sebagai endpoint backend untuk menyimpan catatan administrasi ke Google Sheets.

## 5. Uji alur pengguna

1. Buka website dan pilih Continue with Google.
2. Setelah masuk, klik **Hubungkan** pada status Google Drive.
3. Berikan izin Google Drive pada akun Google yang sama dengan akun login website.
4. Website akan membuat folder `My Drive/DocuSpace` pada akun tersebut.
5. Setelah Drive terhubung, upload file. File disimpan di IndexedDB browser dan diunggah ke folder Google Drive pengguna.
6. Coba PDF Workspace: Merge PDF, Split PDF, Organize PDF, dan Images to PDF.
7. Pada Settings, pengguna dapat mengaktifkan berbagi lokasi dan/atau akses backup administrator secara terpisah.

## 6. Uji administrator

1. Masuk menggunakan akun yang tercantum di `adminEmails`.
2. Pilih **Admin console → Refresh data**.
3. Setujui akses read-only Google Sheets.
4. Pastikan akun admin sudah dibagikan Google Spreadsheet sebagai Viewer.
5. Uji dengan akun pengguna lain untuk memastikan admin melihat metadata/event dan hanya dapat membuka folder Drive pengguna yang secara eksplisit mengaktifkan **Administrator backup access**.

## Catatan penting

- Salinan lokal berada di IndexedDB browser/perangkat pengguna, bukan otomatis di folder Windows/Mac. Website tidak boleh menulis ke folder komputer secara diam-diam. Pengguna dapat mengunduh file untuk menyimpannya ke folder perangkat.
- Salinan lokal tidak tersinkron antarperangkat. Google Drive merupakan salinan cloud lintas perangkat.
- Agar setiap upload memiliki dua salinan, website meminta pengguna menghubungkan Google Drive sebelum memilih file untuk di-upload.
- Jika Drive upload gagal setelah salinan lokal terbentuk, item dapat berstatus local-only/failed. Hubungkan ulang Drive dan lakukan sinkronisasi ulang; verifikasi status sebelum mengandalkan backup cloud.
- Token akses Drive berada di memori browser, tidak disimpan ke Google Sheets atau localStorage. Setelah reload atau token kedaluwarsa, pengguna mungkin perlu menghubungkan Drive lagi.
- Lokasi hanya dikirim saat toggle aktif dan halaman website tetap terbuka. Browser harus memberikan izin lokasi. Mematikan toggle menghapus riwayat lokasi pengguna dari tab Locations.
- Mengaktifkan Administrator backup access akan membagikan seluruh folder DocuSpace (termasuk file di dalamnya) sebagai Viewer kepada email administrator yang dikonfigurasi.
- Google Sheets menyimpan metadata dan aktivitas, bukan isi file. File binary berada di IndexedDB dan Google Drive.
- Starter ini belum menjalani audit keamanan dan belum siap langsung digunakan untuk dokumen sensitif atau layanan publik berskala besar.

## Batasan fitur MVP

Fitur PDF yang sudah dibuat: Merge, Split berdasarkan page/range, Organize (reorder/extract dan rotasi), serta JPG/PNG to PDF. OCR, Office-to-PDF, PDF compression, watermark, video/audio transcoding, antivirus scanning, paket berlangganan, dan payment gateway belum dibuat.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../../admin-control/index.html', import.meta.url), 'utf8');
const config = JSON.parse(readFileSync(new URL('../capacitor.config.json', import.meta.url), 'utf8'));
const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
const failures = [];
for (let i = 0; i < scriptTags.length; i++) {
  const [, attributes, source] = scriptTags[i];
  if (/application\/ld\+json/i.test(attributes)) continue;
  try { new vm.Script(source, { filename: 'admin-control/index.html:inline-script-' + (i + 1) }); }
  catch (error) { failures.push(error.stack || String(error)); }
}
if (failures.length) {
  console.error('Admin Control Room JavaScript validation failed:');
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
const required = [
  "request('/auth/login'",
  "request('/api/admin/session')",
  "if(!s.isAdmin)",
  "request('/auth/logout'",
  "sessionStorage.setItem('alu_v101_owner_token'",
  "https://artistlevelup.com.ng",
  "id=\"downloadAdminApk\"",
  "/api/admin/android/apk"
];
for (const marker of required) {
  if (!html.includes(marker)) throw new Error('Admin Control Room security/API marker missing: ' + marker);
}
if (config.appId !== 'com.artistlevelup.admin') throw new Error('Admin APK must use its own unique Android application ID.');
if (config.appName !== 'Artist Level Up Admin') throw new Error('Admin APK app name is incorrect.');
if (config.server?.url !== 'https://artistlevelup.com.ng/admin-control/') throw new Error('Admin APK must open the current V101 browser-based Owner Control Room.');
if (!config.server.allowNavigation.includes('artistlevelup.com.ng')) throw new Error('Admin APK must allow the V101 website and Cloudflare API origin.');
if (!config.server.allowNavigation.includes('artistlevelup.com.ng')) throw new Error('Admin APK must allow the V101 Cloudflare API origin.');
const nativePatch = readFileSync(new URL('./patch-android.mjs', import.meta.url), 'utf8');
for (const marker of ['downloadAdminApk', 'DownloadManager', '/api/admin/android/apk', 'loginSucceeded', 'PULL_TO_REFRESH_DP']) {
  if (!nativePatch.includes(marker)) throw new Error('Native Admin APK feature missing: ' + marker);
}
console.log('Validated ' + scriptTags.length + ' Admin Control Room script blocks, owner-session gate, Cloudflare Admin/API origins and separate Android app identity.');

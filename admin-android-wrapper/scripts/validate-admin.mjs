import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../../admin-control/index.html', import.meta.url), 'utf8');
const config = JSON.parse(readFileSync(new URL('../capacitor.config.json', import.meta.url), 'utf8'));
const scriptTags = [...html.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi)];
const failures = [];
for (let i = 0; i < scriptTags.length; i++) {
  const [, attributes, source] = scriptTags[i];
  if (/application\\/ld\\+json/i.test(attributes)) continue;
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
  "https://artistlevelup.com.ng"
];
for (const marker of required) {
  if (!html.includes(marker)) throw new Error('Admin Control Room security/API marker missing: ' + marker);
}
if (config.appId !== 'com.artistlevelup.admin') throw new Error('Admin APK must use its own unique Android application ID.');
if (config.appName !== 'Artist Level Up Admin') throw new Error('Admin APK app name is incorrect.');
if (config.server?.url !== 'https://artist-level-up-admin-v101.otunbacashmonnie1.workers.dev') throw new Error('Admin APK must open the Cloudflare Owner Control Room URL.');
if (!config.server.allowNavigation.includes('artist-level-up-admin-v101.otunbacashmonnie1.workers.dev')) throw new Error('Admin APK must allow the Cloudflare Admin origin.');
if (!config.server.allowNavigation.includes('artistlevelup.com.ng')) throw new Error('Admin APK must allow the V101 Cloudflare API origin.');
console.log('Validated ' + scriptTags.length + ' Admin Control Room script blocks, owner-session gate, Cloudflare Admin/API origins and separate Android app identity.');

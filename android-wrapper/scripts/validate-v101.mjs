import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
const failures = [];

for (let i = 0; i < scriptTags.length; i++) {
  const [, attributes, source] = scriptTags[i];
  if (/application\/ld\+json/i.test(attributes)) continue;
  try {
    new vm.Script(source, { filename: 'index.html:inline-script-' + (i + 1) });
  } catch (error) {
    failures.push(error.stack || String(error));
  }
}

if (failures.length) {
  console.error('V101 inline JavaScript validation failed:');
  for (const failure of failures) console.error(failure);
  process.exit(1);
}

const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]));
const targets = [...html.matchAll(/\bdata-go=["']([^"']+)["']/g)].map(match => match[1]).filter(target => !target.includes('$' + '{'));
const externalTargets = new Set(['artistLive']);
const missing = [...new Set(targets.filter(target => !ids.has(target) && !externalTargets.has(target)))];
if (missing.length) {
  console.error('V101 navigation targets without matching IDs:', missing.join(', '));
  process.exit(1);
}

console.log('Validated ' + scriptTags.length + ' inline script blocks and ' + new Set(targets).size + ' navigation targets.');


const memberGateScript = scriptTags.find(([, attributes]) => attributes.includes('aluV101MemberAccessGate'))?.[2];
if (!memberGateScript) throw new Error('V101 member-gate script was not found.');

const pages = {};
for (const id of ['home', 'register', 'dashboard']) {
  pages[id] = {
    classList: {
      active: false,
      add(name) { if (name === 'active') this.active = true; },
      remove(name) { if (name === 'active') this.active = false; }
    }
  };
}

const mockWindow = { addEventListener() {} };
const mockDocument = {
  readyState: 'loading',
  addEventListener() {},
  querySelectorAll(selector) {
    return selector === '.page' ? Object.values(pages) : [];
  },
  getElementById(id) {
    return pages[id] || null;
  }
};

new Function('window', 'document', memberGateScript)(mockWindow, mockDocument);
const gate = mockWindow.ALU_MEMBER_GATE_V101;
if (!gate || typeof gate.ensureArtist !== 'function' || typeof gate.open !== 'function') {
  throw new Error('V101 member gate did not initialize its required navigation methods.');
}
gate.ensureArtist = async () => ({ id: 'ci-artist', artist_name: 'CI Artist' });

const goStart = html.indexOf('function go(id,push=true){');
const goEnd = html.indexOf("\nwindow.addEventListener('popstate'", goStart);
if (goStart < 0 || goEnd < 0) throw new Error('V101 main go() function could not be isolated.');

const state = {
  userRegistered: true,
  memberAccessV101: true,
  artistRegistered: false,
  userAccount: { email: 'ci@example.com' },
  profile: {}
};
const go = new Function(
  'state', 'window', 'document', 'history', 'localStorage',
  'toast', 'save', 'renderAll', 'scrollTo', 'liveRoom', 'aluV101RestoreArtistState',
  html.slice(goStart, goEnd) + '; return go;'
)(
  state,
  mockWindow,
  mockDocument,
  { pushState() {}, replaceState() {} },
  { setItem() {} },
  () => {},
  () => {},
  () => {},
  () => {},
  { style: { setProperty() {} } },
  () => {}
);

go('dashboard');
await new Promise(resolve => setTimeout(resolve, 0));
if (!pages.dashboard.classList.active || state.artistRegistered !== true) {
  throw new Error('V101 dashboard navigation smoke test failed after artist verification.');
}
console.log('V101 member-gate initialization and dashboard navigation smoke test passed.');

const homeBrandStart = html.indexOf('<button class="listener-brand"');
const homeBrandEnd = html.indexOf('</button>', homeBrandStart);
const homeBrand = homeBrandStart >= 0 && homeBrandEnd > homeBrandStart
  ? html.slice(homeBrandStart, homeBrandEnd)
  : '';
if (!homeBrand.includes('class="listener-brand-mark" src="https://artistlevelup.com.ng/icons/artist-level-up-logo.jpg') ||
    !homeBrand.includes('https://artistlevelup.com.ng/icons/artist-level-up.svg')) {
  throw new Error('V101 home header must display the actual Artist Level Up logo asset.');
}
const homeBrandCssStart = html.indexOf('.listener-brand img.listener-brand-mark{');
const homeBrandCssEnd = html.indexOf('}', homeBrandCssStart);
const homeBrandCss = homeBrandCssStart >= 0 ? html.slice(homeBrandCssStart, homeBrandCssEnd) : '';
if (!homeBrandCss.includes('display:block!important') || !homeBrandCss.includes('object-fit:contain!important')) {
  throw new Error('V101 home logo image must render as a visible block with contain sizing.');
}
const gateLogoStart = html.indexOf('<div class="alu-member-logo">');
const gateLogoEnd = html.indexOf('</div>', gateLogoStart);
const memberLogo = gateLogoStart >= 0 && gateLogoEnd > gateLogoStart
  ? html.slice(gateLogoStart, gateLogoEnd)
  : '';
if (!memberLogo.includes('https://artistlevelup.com.ng/icons/artist-level-up-logo.jpg') ||
    !memberLogo.includes('https://artistlevelup.com.ng/icons/artist-level-up.svg')) {
  throw new Error('V101 registration/login gate must use the production logo and SVG fallback.');
}
for (const asset of ['../../icons/artist-level-up-logo.jpg', '../../icons/artist-level-up.svg']) {
  const bytes = readFileSync(new URL(asset, import.meta.url));
  if (!bytes.length) throw new Error('V101 logo asset is empty: ' + asset);
}
console.log('V101 home and registration logo markup and source assets validated.');


const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const plugin of ['@capacitor/app', '@capacitor/browser']) {
  if (!packageJson.dependencies?.[plugin]) throw new Error('Missing Capacitor auth plugin: ' + plugin);
}
for (const marker of ['aluStartNativeGoogle', 'aluHandleNativeGoogleReturn', 'aluResetGoogleButton', 'aluWatchGoogleAttempt', 'appStateChange', 'Google sign-in timed out', 'ALU_GOOGLE_PKCE_V101', '/api/auth/google/exchange']) {
  if (!html.includes(marker)) throw new Error('Missing native Google auth marker: ' + marker);
}
console.log('V101 native Google auth dependencies and callback markers validated.');
 + '{'));
const externalTargets = new Set(['artistLive']);
const missing = [...new Set(targets.filter(target => !ids.has(target) && !externalTargets.has(target)))];

if (missing.length) {
  console.error('V101 navigation targets without matching IDs:', missing.join(', '));
  process.exit(1);
}

console.log('Validated ' + scriptTags.length + ' inline script blocks and ' + new Set(targets).size + ' navigation targets.');


const memberGateScript = scriptTags.find(([, attributes]) => attributes.includes('aluV101MemberAccessGate'))?.[2];
if (!memberGateScript) throw new Error('V101 member-gate script was not found.');

const pages = {};
for (const id of ['home', 'register', 'dashboard']) {
  pages[id] = {
    classList: {
      active: false,
      add(name) { if (name === 'active') this.active = true; },
      remove(name) { if (name === 'active') this.active = false; }
    }
  };
}

const mockWindow = { addEventListener() {} };
const mockDocument = {
  readyState: 'loading',
  addEventListener() {},
  querySelectorAll(selector) {
    return selector === '.page' ? Object.values(pages) : [];
  },
  getElementById(id) {
    return pages[id] || null;
  }
};

new Function('window', 'document', memberGateScript)(mockWindow, mockDocument);
const gate = mockWindow.ALU_MEMBER_GATE_V101;
if (!gate || typeof gate.ensureArtist !== 'function' || typeof gate.open !== 'function') {
  throw new Error('V101 member gate did not initialize its required navigation methods.');
}
gate.ensureArtist = async () => ({ id: 'ci-artist', artist_name: 'CI Artist' });

const goStart = html.indexOf('function go(id,push=true){');
const goEnd = html.indexOf("\nwindow.addEventListener('popstate'", goStart);
if (goStart < 0 || goEnd < 0) throw new Error('V101 main go() function could not be isolated.');

const state = {
  userRegistered: true,
  memberAccessV101: true,
  artistRegistered: false,
  userAccount: { email: 'ci@example.com' },
  profile: {}
};
const go = new Function(
  'state', 'window', 'document', 'history', 'localStorage',
  'toast', 'save', 'renderAll', 'scrollTo', 'aluV101RestoreArtistState',
  html.slice(goStart, goEnd) + '; return go;'
)(
  state,
  mockWindow,
  mockDocument,
  { pushState() {}, replaceState() {} },
  { setItem() {} },
  () => {},
  () => {},
  () => {},
  () => {},
  () => {}
);

go('dashboard');
await new Promise(resolve => setTimeout(resolve, 0));
if (!pages.dashboard.classList.active || state.artistRegistered !== true) {
  throw new Error('V101 dashboard navigation smoke test failed after artist verification.');
}
console.log('V101 member-gate initialization and dashboard navigation smoke test passed.');

const homeBrandStart = html.indexOf('<button class="listener-brand"');
const homeBrandEnd = html.indexOf('</button>', homeBrandStart);
const homeBrand = homeBrandStart >= 0 && homeBrandEnd > homeBrandStart
  ? html.slice(homeBrandStart, homeBrandEnd)
  : '';
if (!homeBrand.includes('class="listener-brand-mark" src="https://artistlevelup.com.ng/icons/artist-level-up-logo.jpg') ||
    !homeBrand.includes('https://artistlevelup.com.ng/icons/artist-level-up.svg')) {
  throw new Error('V101 home header must display the actual Artist Level Up logo asset.');
}
const homeBrandCssStart = html.indexOf('.listener-brand img.listener-brand-mark{');
const homeBrandCssEnd = html.indexOf('}', homeBrandCssStart);
const homeBrandCss = homeBrandCssStart >= 0 ? html.slice(homeBrandCssStart, homeBrandCssEnd) : '';
if (!homeBrandCss.includes('display:block!important') || !homeBrandCss.includes('object-fit:contain!important')) {
  throw new Error('V101 home logo image must render as a visible block with contain sizing.');
}
const gateLogoStart = html.indexOf('<div class="alu-member-logo">');
const gateLogoEnd = html.indexOf('</div>', gateLogoStart);
const memberLogo = gateLogoStart >= 0 && gateLogoEnd > gateLogoStart
  ? html.slice(gateLogoStart, gateLogoEnd)
  : '';
if (!memberLogo.includes('https://artistlevelup.com.ng/icons/artist-level-up-logo.jpg') ||
    !memberLogo.includes('https://artistlevelup.com.ng/icons/artist-level-up.svg')) {
  throw new Error('V101 registration/login gate must use the production logo and SVG fallback.');
}
for (const asset of ['../../icons/artist-level-up-logo.jpg', '../../icons/artist-level-up.svg']) {
  const bytes = readFileSync(new URL(asset, import.meta.url));
  if (!bytes.length) throw new Error('V101 logo asset is empty: ' + asset);
}
console.log('V101 home and registration logo markup and source assets validated.');


const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const plugin of ['@capacitor/app', '@capacitor/browser']) {
  if (!packageJson.dependencies?.[plugin]) throw new Error('Missing Capacitor auth plugin: ' + plugin);
}
for (const marker of ['aluStartNativeGoogle', 'aluHandleNativeGoogleReturn', 'aluResetGoogleButton', 'aluWatchGoogleAttempt', 'appStateChange', 'Google sign-in timed out', 'ALU_GOOGLE_PKCE_V101', '/api/auth/google/exchange']) {
  if (!html.includes(marker)) throw new Error('Missing native Google auth marker: ' + marker);
}
console.log('V101 native Google auth dependencies and callback markers validated.');

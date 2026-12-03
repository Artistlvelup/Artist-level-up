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
const targets = [...html.matchAll(/\bdata-go=["']([^"']+)["']/g)]
  .map(match => match[1])
  .filter(target => !target.includes('$' + '{'));
const missing = [...new Set(targets.filter(target => !ids.has(target)))];

if (missing.length) {
  console.error('V101 navigation targets without matching IDs:', missing.join(', '));
  process.exit(1);
}

console.log('Validated ' + scriptTags.length + ' inline script blocks and ' + new Set(targets).size + ' navigation targets.');

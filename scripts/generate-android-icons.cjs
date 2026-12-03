const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const root = process.cwd();
const source = path.join(root, 'icons', 'artist-level-up-logo.jpg');
const res = path.join(root, 'android', 'app', 'src', 'main', 'res');
if (!fs.existsSync(source)) throw new Error('V101 brand logo SVG is missing: ' + source);
if (!fs.existsSync(res)) throw new Error('Android resources folder is missing: ' + res);

async function writePng(folder, name, size, padding = 0) {
  const dir = path.join(res, folder);
  fs.mkdirSync(dir, { recursive: true });
  let image = sharp(source, { failOn: 'none' }).resize(size - padding * 2, size - padding * 2, {
    fit: 'contain',
    background: { r: 0, g: 0, b: 0, alpha: 1 }
  });
  if (padding) {
    image = image.extend({
      top: padding, bottom: padding, left: padding, right: padding,
      background: { r: 0, g: 0, b: 0, alpha: 1 }
    });
  }
  await image.png().toFile(path.join(dir, name + '.png'));
}

async function main() {
  const legacy = [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 72],
    ['mipmap-xhdpi', 96],
    ['mipmap-xxhdpi', 144],
    ['mipmap-xxxhdpi', 192]
  ];
  for (const [folder, size] of legacy) {
    await writePng(folder, 'ic_launcher', size);
    await writePng(folder, 'ic_launcher_round', size);
  }

  // Android adaptive icons use a 108dp foreground canvas at xxxhdpi.
  await writePng('mipmap-xxxhdpi', 'ic_launcher_foreground', 432, 54);
  const anydpi = path.join(res, 'mipmap-anydpi-v26');
  fs.mkdirSync(anydpi, { recursive: true });
  const adaptive = '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">' +
    '<background android:drawable="@color/ic_launcher_background"/>' +
    '<foreground android:drawable="@mipmap/ic_launcher_foreground"/>' +
    '</adaptive-icon>\n';
  fs.writeFileSync(path.join(anydpi, 'ic_launcher.xml'), adaptive);
  fs.writeFileSync(path.join(anydpi, 'ic_launcher_round.xml'), adaptive);

  const values = path.join(res, 'values');
  fs.mkdirSync(values, { recursive: true });
  fs.writeFileSync(path.join(values, 'ic_launcher_background.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#050505</color></resources>\n');
  console.log('Generated Artist Level Up V101 launcher icons for legacy and adaptive Android launchers.');
}

main().catch(error => { console.error(error); process.exit(1); });

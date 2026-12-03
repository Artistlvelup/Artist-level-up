import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve("android");
const res = path.join(root, "app/src/main/res");
await fs.access(path.join(root, "app/src/main/AndroidManifest.xml"));

const emblem = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
<defs>
  <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#fff2a6"/><stop offset=".28" stop-color="#ffbd35"/>
    <stop offset=".58" stop-color="#d87908"/><stop offset=".82" stop-color="#ffcf59"/>
    <stop offset="1" stop-color="#8d3900"/>
  </linearGradient>
  <linearGradient id="red" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#fff0a0"/><stop offset=".45" stop-color="#ff8b13"/>
    <stop offset="1" stop-color="#a92808"/>
  </linearGradient>
  <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">
    <feGaussianBlur stdDeviation="9"/>
  </filter>
</defs>
<rect width="512" height="512" rx="90" fill="#080808"/>
<ellipse cx="256" cy="265" rx="211" ry="103" fill="none" stroke="#a95708" stroke-width="13" opacity=".95" transform="rotate(-28 256 265)"/>
<ellipse cx="256" cy="265" rx="211" ry="103" fill="none" stroke="#ffd36b" stroke-width="5" opacity=".95" transform="rotate(-28 256 265)"/>
<path d="M256 60 L444 448 L352 448 L256 239 L160 448 L68 448 Z" fill="#6e2b00" opacity=".7" filter="url(#shadow)" transform="translate(0 8)"/>
<path d="M256 54 L444 444 L350 444 L256 247 L162 444 L68 444 Z" fill="url(#gold)" stroke="#ffdf87" stroke-width="8" stroke-linejoin="round"/>
<path d="M256 178 L314 301 L198 301 Z" fill="#080808"/>
<path d="M245 213 L245 283 L300 248 Z" fill="url(#red)" stroke="#ffdf87" stroke-width="4" stroke-linejoin="round"/>
<path d="M104 397 Q256 465 408 397" fill="none" stroke="#ff9e22" stroke-width="9" stroke-linecap="round" opacity=".9"/>
<path d="M124 132 Q256 55 388 132" fill="none" stroke="#ffe19a" stroke-width="6" stroke-linecap="round" opacity=".8"/>
</svg>`);

async function render(size) {
  return sharp(emblem).resize(size, size, { fit: "contain" }).png().toBuffer();
}

for (const [folder, size] of [
  ["mipmap-mdpi", 48], ["mipmap-hdpi", 72], ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144], ["mipmap-xxxhdpi", 192]
]) {
  const dir = path.join(res, folder);
  await fs.mkdir(dir, { recursive: true });
  const png = await render(size);
  await fs.writeFile(path.join(dir, "ic_launcher.png"), png);
  await fs.writeFile(path.join(dir, "ic_launcher_round.png"), png);
}

const drawable = path.join(res, "drawable-nodpi");
await fs.mkdir(drawable, { recursive: true });
await fs.writeFile(path.join(drawable, "ic_launcher_foreground.png"), await render(432));

const values = path.join(res, "values");
await fs.mkdir(values, { recursive: true });
await fs.writeFile(path.join(values, "ic_launcher_background.xml"),
  '<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#080808</color></resources>\n');

const adaptive = path.join(res, "mipmap-anydpi-v26");
await fs.mkdir(adaptive, { recursive: true });
const xml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
`;
await fs.writeFile(path.join(adaptive, "ic_launcher.xml"), xml);
await fs.writeFile(path.join(adaptive, "ic_launcher_round.xml"), xml);
console.log("Generated Android launcher icon artwork and adaptive icons.");

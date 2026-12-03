import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve("android");
const res = path.join(root, "app/src/main/res");
const approvedLogo = path.resolve("../icons/artist-level-up-logo.jpg");
await fs.access(path.join(root, "app/src/main/AndroidManifest.xml"));
await fs.access(approvedLogo);

async function renderLogo(size) {
  return sharp(approvedLogo)
    .rotate()
    .resize(size, size, { fit: "contain", background: "#080808" })
    .flatten({ background: "#080808" })
    .png()
    .toBuffer();
}

for (const [folder, size] of [
  ["mipmap-mdpi", 48], ["mipmap-hdpi", 72], ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144], ["mipmap-xxxhdpi", 192]
]) {
  const dir = path.join(res, folder);
  await fs.mkdir(dir, { recursive: true });
  const png = await renderLogo(size);
  await fs.writeFile(path.join(dir, "ic_launcher.png"), png);
  await fs.writeFile(path.join(dir, "ic_launcher_round.png"), png);
}

const drawable = path.join(res, "drawable-nodpi");
await fs.mkdir(drawable, { recursive: true });
await fs.writeFile(path.join(drawable, "ic_launcher_foreground.png"), await renderLogo(432));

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

// Branded native launch artwork: the approved logo centered on a clean black field.
const splashLogo = await sharp(approvedLogo)
  .rotate()
  .resize(640, 640, { fit: "contain" })
  .png()
  .toBuffer();
const splash = await sharp({
  create: { width: 1024, height: 1024, channels: 4, background: "#080808" }
}).composite([{ input: splashLogo, gravity: "centre" }]).png().toBuffer();
await fs.writeFile(path.join(drawable, "splash.png"), splash);

console.log("Generated Android launcher icons and native splash from the approved Artist Level Up logo.");

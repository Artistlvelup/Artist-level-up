import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve("android");
const source = path.resolve("../icons/artist-level-up-logo.jpg");
const res = path.join(root, "app/src/main/res");

await fs.access(source);
await fs.access(path.join(root, "app/src/main/AndroidManifest.xml"));

const densities = [
  ["mipmap-mdpi", 48],
  ["mipmap-hdpi", 72],
  ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144],
  ["mipmap-xxxhdpi", 192],
];

for (const [folder, size] of densities) {
  const dir = path.join(res, folder);
  await fs.mkdir(dir, { recursive: true });
  const output = await sharp(source)
    .resize(size, size, { fit: "contain", background: "#080808" })
    .jpeg({ quality: 94 })
    .png()
    .toBuffer();
  await fs.writeFile(path.join(dir, "ic_launcher.png"), output);
  await fs.writeFile(path.join(dir, "ic_launcher_round.png"), output);
}

const drawable = path.join(res, "drawable-nodpi");
await fs.mkdir(drawable, { recursive: true });
await fs.writeFile(
  path.join(drawable, "ic_launcher_foreground.png"),
  await sharp(source)
    .resize(432, 432, { fit: "contain", background: "#080808" })
    .png()
    .toBuffer()
);

const values = path.join(res, "values");
await fs.mkdir(values, { recursive: true });
await fs.writeFile(
  path.join(values, "ic_launcher_background.xml"),
  '<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#080808</color></resources>\n'
);

const adaptive = path.join(res, "mipmap-anydpi-v26");
await fs.mkdir(adaptive, { recursive: true });
const xml = (round = false) => `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
`;
await fs.writeFile(path.join(adaptive, "ic_launcher.xml"), xml());
await fs.writeFile(path.join(adaptive, "ic_launcher_round.xml"), xml(true));

console.log("Applied approved Artist Level Up gold emblem to legacy and adaptive Android launcher icons.");

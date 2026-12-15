import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const manifest = path.resolve("android/app/src/main/AndroidManifest.xml");
const res = path.resolve("android/app/src/main/res");
await fs.access(manifest);
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fff0a0"/><stop offset=".5" stop-color="#ffc247"/><stop offset="1" stop-color="#a85b08"/></linearGradient></defs><rect width="512" height="512" rx="92" fill="#071321"/><path d="M256 48 430 112v128c0 112-72 181-174 224C154 421 82 352 82 240V112Z" fill="#102b45" stroke="url(#g)" stroke-width="17" stroke-linejoin="round"/><path d="m256 139 28 65 70 6-53 45 16 69-61-37-61 37 16-69-53-45 70-6Z" fill="url(#g)" stroke="#fff0a0" stroke-width="7" stroke-linejoin="round"/><path d="M174 350h164" stroke="#ffc247" stroke-width="13" stroke-linecap="round"/></svg>';
const emblem = Buffer.from(svg);
async function render(size) { return sharp(emblem).resize(size,size,{fit:"contain"}).png().toBuffer(); }
for (const [folder,size] of [["mipmap-mdpi",48],["mipmap-hdpi",72],["mipmap-xhdpi",96],["mipmap-xxhdpi",144],["mipmap-xxxhdpi",192]]) {
  const dir=path.join(res,folder); await fs.mkdir(dir,{recursive:true});
  const png=await render(size);
  await fs.writeFile(path.join(dir,"ic_launcher.png"),png);
  await fs.writeFile(path.join(dir,"ic_launcher_round.png"),png);
}
const drawable=path.join(res,"drawable-nodpi"); await fs.mkdir(drawable,{recursive:true});
await fs.writeFile(path.join(drawable,"ic_launcher_foreground.png"),await render(432));
const values=path.join(res,"values"); await fs.mkdir(values,{recursive:true});
await fs.writeFile(path.join(values,"ic_launcher_background.xml"),'<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#071321</color></resources>\n');
const adaptive=path.join(res,"mipmap-anydpi-v26"); await fs.mkdir(adaptive,{recursive:true});
const xml='<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android"><background android:drawable="@color/ic_launcher_background"/><foreground android:drawable="@drawable/ic_launcher_foreground"/></adaptive-icon>\n';
await fs.writeFile(path.join(adaptive,"ic_launcher.xml"),xml);
await fs.writeFile(path.join(adaptive,"ic_launcher_round.xml"),xml);
console.log("Generated separate Admin Control Room launcher icon.");

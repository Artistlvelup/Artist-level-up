import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const manifest = path.resolve("android/app/src/main/AndroidManifest.xml");
const res = path.resolve("android/app/src/main/res");
const emblem = path.resolve("assets/admin-control-icon.jpg");
await fs.access(manifest);
await fs.access(emblem);
async function render(size) { return sharp(emblem,{failOn:"none"}).resize(size,size,{fit:"cover"}).png().toBuffer(); }
for (const [folder,size] of [["mipmap-mdpi",48],["mipmap-hdpi",72],["mipmap-xhdpi",96],["mipmap-xxhdpi",144],["mipmap-xxxhdpi",192]]) {
  const dir=path.join(res,folder); await fs.mkdir(dir,{recursive:true});
  const png=await render(size);
  await fs.writeFile(path.join(dir,"ic_launcher.png"),png);
  await fs.writeFile(path.join(dir,"ic_launcher_round.png"),png);
}
const drawable=path.join(res,"drawable-nodpi"); await fs.mkdir(drawable,{recursive:true});
await fs.writeFile(path.join(drawable,"ic_launcher_foreground.png"),await render(432));
const values=path.join(res,"values"); await fs.mkdir(values,{recursive:true});
await fs.writeFile(path.join(values,"ic_launcher_background.xml"),'<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#080604</color></resources>\n');
const adaptive=path.join(res,"mipmap-anydpi-v26"); await fs.mkdir(adaptive,{recursive:true});
const xml='<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android"><background android:drawable="@color/ic_launcher_background"/><foreground android:drawable="@drawable/ic_launcher_foreground"/></adaptive-icon>\n';
await fs.writeFile(path.join(adaptive,"ic_launcher.xml"),xml);
await fs.writeFile(path.join(adaptive,"ic_launcher_round.xml"),xml);
console.log("Generated the new black-and-gold Admin Control launcher icon.");

import fs from "node:fs";
import path from "node:path";
const file=path.resolve("android/app/src/main/AndroidManifest.xml");
if(!fs.existsSync(file))throw new Error("Generated AndroidManifest.xml was not found");
let xml=fs.readFileSync(file,"utf8");
if(xml.includes('android:scheme="artistlevelup"')&&xml.includes('android:path="/callback"')){console.log("Google sign-in callback already registered");process.exit(0)}
const activity=xml.match(/<activity\b[^>]*android:name="[^"]*MainActivity"[^>]*>[\s\S]*?<\/activity>/);
if(!activity)throw new Error("MainActivity declaration was not found in AndroidManifest.xml");
const filter='\n            <intent-filter>\n                <action android:name="android.intent.action.VIEW" />\n                <category android:name="android.intent.category.DEFAULT" />\n                <category android:name="android.intent.category.BROWSABLE" />\n                <data android:scheme="artistlevelup" android:host="auth" android:path="/callback" />\n            </intent-filter>\n        ';
xml=xml.replace(activity[0],activity[0].replace("</activity>",filter+"</activity>"));
fs.writeFileSync(file,xml);
console.log("Registered artistlevelup://auth/callback");

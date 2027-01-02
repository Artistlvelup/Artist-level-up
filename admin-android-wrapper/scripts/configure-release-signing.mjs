import { readFileSync, writeFileSync } from 'node:fs';

const gradlePath = 'android/app/build.gradle';
let gradle = readFileSync(gradlePath, 'utf8');
if (gradle.includes('signingConfigs {')) throw new Error('Signing configuration already exists; refusing to duplicate it.');
const required = ['ALU_ADMIN_KEYSTORE_PATH','ALU_ADMIN_ANDROID_KEYSTORE_PASSWORD','ALU_ADMIN_ANDROID_KEY_ALIAS','ALU_ADMIN_ANDROID_KEY_PASSWORD'];
for (const key of required) if (!process.env[key]) throw new Error('Missing required signing environment variable: ' + key);
const block = `
android {
    signingConfigs {
        release {
            storeFile file(System.getenv('ALU_ADMIN_KEYSTORE_PATH'))
            storePassword System.getenv('ALU_ADMIN_ANDROID_KEYSTORE_PASSWORD')
            keyAlias System.getenv('ALU_ADMIN_ANDROID_KEY_ALIAS')
            keyPassword System.getenv('ALU_ADMIN_ANDROID_KEY_PASSWORD')
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
        }
    }
}
`;
gradle += '\n' + block;
writeFileSync(gradlePath, gradle, 'utf8');
console.log('Configured release signing; secret values were not written to source.');

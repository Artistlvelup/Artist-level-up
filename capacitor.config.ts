import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.artistlevelup.app',
  appName: 'Artist Level Up',
  webDir: 'www',
  server: {
    url: 'https://artistlevelup.com.ng/?aluNativeApp=1',
    cleartext: false,
    allowNavigation: [
      'artistlevelup.com.ng',
      'www.artistlevelup.com.ng',
      '*.artistlevelup.com.ng'
    ]
  }
};

export default config;

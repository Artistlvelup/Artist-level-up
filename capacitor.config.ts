import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.artistlevelup.app',
  appName: 'Artist Level Up',
  android: {
    // Keep the Android WebView clear of system status/navigation bars on Android 15+.
    adjustMarginsForEdgeToEdge: 'auto'
  },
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

import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.gravity.wallet',
  appName: 'Gravity Wallet',
  webDir: 'dist',
  server: {
    androidScheme: 'http',
    iosScheme: 'https',
    cleartext: true
  }
};

export default config;

import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.playinfinity.app',
  appName: 'Play Infinity',
  webDir: 'dist',
  server: {
    url: 'https://play-infinity.stream',
    cleartext: true
  },
  plugins: {
    FirebaseMessaging: {
      // Foreground: exibe banner/badge/som em vez de so entregar pro JS
      // (sem isso, push com app aberto nunca aparece na status bar).
      presentationOptions: ["alert", "badge", "sound"]
    },
    SplashScreen: {
      launchShowDuration: 1500,
      launchAutoHide: true,
      backgroundColor: "#000000",
      showSpinner: true,
      spinnerColor: "#E50914"
    }
  }
};

export default config;

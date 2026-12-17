import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.playinfinity.app',
  appName: 'Play Infinity',
  webDir: 'dist',
  server: {
    url: 'https://play-infinity.stream',
    cleartext: true,
    // Offline de verdade no Android: o app carrega o site remoto e,
    // sem rede (e sem shell em cache no WebView), a tela seria o erro
    // do WebView. errorPath serve a página LOCAL empacotada
    // (public/offline.html -> dist/offline.html) que lista/toca os
    // downloads do aparelho. Só vale após cap sync + novo AAB.
    errorPath: 'offline.html'
  },
  plugins: {
    FirebaseMessaging: {
      // Foreground: exibe banner/badge/som em vez de so entregar pro JS
      // (sem isso, push com app aberto nunca aparece na status bar).
      presentationOptions: ["alert", "badge", "sound"]
    },
    // Status bar imersiva (plugin local StatusBar): transparente sobre a
    // capa, ícones claros. O efeito real é nativo (MainActivity
    // EdgeToEdge + sem padding-top); aqui fica a intenção declarada.
    StatusBar: {
      style: "DARK",
      overlaysWebView: true,
      backgroundColor: "#00000000"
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

package com.playinfinity.app;

import android.os.Bundle;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;
import android.os.PowerManager;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioManager;
import android.graphics.drawable.Icon;
import android.util.Rational;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import android.content.res.Configuration;
import android.app.UiModeManager;
import android.webkit.PermissionRequest;
import android.webkit.CookieManager;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import android.graphics.Color;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.lifecycle.Lifecycle;
import android.content.pm.PackageManager;
import android.Manifest;
import java.util.Collections;

public class MainActivity extends BridgeActivity {
    public static volatile boolean isVideoPlaying = false;
    // JS (App.tsx) registrou o dono do botão voltar. Sem isso (WebView
    // ainda carregando/morto), o voltar cai no comportamento padrão —
    // nunca prender o usuário num app sem resposta ao voltar.
    public static volatile boolean jsBackHandlerReady = false;
    public static final String ACTION_PIP_CONTROL = "com.playinfinity.app.PIP_CONTROL";
    public static final String EXTRA_CONTROL_TYPE = "control_type";
    public static final int CONTROL_TYPE_PLAY = 1;
    public static final int CONTROL_TYPE_PAUSE = 2;
    private static final int REQUEST_CODE_PLAY = 1001;
    private static final int REQUEST_CODE_PAUSE = 1002;
    private static final int RECORD_AUDIO_REQUEST_CODE = 101;
    private PermissionRequest pendingAudioPermissionRequest = null;
    private String[] pendingAudioPermissionResources = null;
    private boolean pipReceiverRegistered = false;
    private boolean noisyReceiverRegistered = false;
    private long lastBackHandledAtMs = 0;

    // Fone/Bluetooth desconectado: sem este receiver o áudio vazava pro
    // alto-falante (WebView não pausa sozinho de forma confiável).
    private final BroadcastReceiver audioNoisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                return;
            }
            try {
                if (bridge != null) {
                    bridge.triggerWindowJSEvent("playinfinity:audio_noisy", "{}");
                }
            } catch (Exception ignored) {}
        }
    };

    private final BroadcastReceiver pipControlReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !ACTION_PIP_CONTROL.equals(intent.getAction())) {
                return;
            }
            int controlType = intent.getIntExtra(EXTRA_CONTROL_TYPE, 0);
            if (controlType == CONTROL_TYPE_PAUSE) {
                isVideoPlaying = false;
                refreshPictureInPictureParams();
                try {
                    if (bridge != null) {
                        bridge.triggerWindowJSEvent("pipControlAction", "{ \"action\": \"pause\" }");
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }
            } else if (controlType == CONTROL_TYPE_PLAY) {
                isVideoPlaying = true;
                refreshPictureInPictureParams();
                try {
                    if (bridge != null) {
                        bridge.triggerWindowJSEvent("pipControlAction", "{ \"action\": \"play\" }");
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }
            }
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Assegura tema limpo sem ActionBar nativa duplicada
        setTheme(R.style.AppTheme_NoActionBar);

        // Edge-to-Edge imersivo estilo HBO Max: capa continua por trás da
        // status bar (transparente, ícones claros sobre a imagem).
        // SystemBarStyle.dark = fundo escuro => ícones do sistema claros.
        EdgeToEdge.enable(this,
                SystemBarStyle.dark(Color.TRANSPARENT),
                SystemBarStyle.dark(Color.TRANSPARENT));

        // Canal de notificacoes push (status bar): IMPORTANCE_HIGH pra aparecer
        // na bandeja com som/heads-up. O channelId casa com o payload do
        // servidor (pushPayload.ts) e com o meta-data do AndroidManifest.
        // Sem canal proprio, o FCM usa o canal fallback de importancia baixa
        // e a notificacao some da status bar em varios aparelhos.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null && nm.getNotificationChannel("play_infinity_updates") == null) {
                NotificationChannel channel = new NotificationChannel(
                        "play_infinity_updates",
                        "Novidades e episódios",
                        NotificationManager.IMPORTANCE_HIGH);
                channel.setDescription("Novos episódios, lançamentos e avisos do Play Infinity");
                channel.enableVibration(true);
                nm.createNotificationChannel(channel);
            }
        }

        registerPlugin(RokuDiscoveryPlugin.class);
        registerPlugin(PiPPlugin.class);
        registerPlugin(StatusBarPlugin.class);
        registerPlugin(OpenNotificationSettingsPlugin.class);
        super.onCreate(savedInstanceState);

        // Oculta programaticamente qualquer ActionBar nativa que possa ser inflada
        try {
            if (getSupportActionBar() != null) {
                getSupportActionBar().hide();
            }
            if (getActionBar() != null) {
                getActionBar().hide();
            }
        } catch (Exception ignored) {}

        // Insets edge-to-edge imersivo: TOPO SEM PADDING — o conteúdo (capa
        // do hero) desenha por trás da status bar transparente, borda
        // infinita estilo HBO Max. A altura da barra vai pro JS
        // (--pi-native-top) pra header/logo/botões descerem abaixo dos
        // ícones do sistema. Laterais (notch em paisagem) e base (nav bar /
        // gesto) seguem com padding nativo: teclado e navegação intactos.
        // PiP/fullscreen do player: tudo zero, como antes.
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content), (view, windowInsets) -> {
            androidx.core.graphics.Insets insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            float density = getResources().getDisplayMetrics().density;
            StatusBarPlugin.setSystemBarInsetsDp(
                    Math.round(insets.top / density),
                    Math.round(insets.bottom / density),
                    Math.round(insets.left / density),
                    Math.round(insets.right / density));
            try {
                if (bridge != null) {
                    bridge.triggerWindowJSEvent("piInsetsChanged",
                            "{ \"top\": " + StatusBarPlugin.getInsetTopDp()
                            + ", \"bottom\": " + StatusBarPlugin.getInsetBottomDp()
                            + ", \"left\": " + StatusBarPlugin.getInsetLeftDp()
                            + ", \"right\": " + StatusBarPlugin.getInsetRightDp() + " }");
                }
            } catch (Exception ignored) {}
            // Teclado virtual (IME): com edge-to-edge o adjustResize não
            // redimensiona mais a janela e este listener consome os
            // insets — sem somar o IME aqui, o teclado cobria o campo
            // focado (login, busca, chat da sala). Vale mesmo com as
            // barras escondidas (chat em fullscreen); só o PiP fica zero.
            int imeBottom = windowInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
            if (isInPictureInPictureMode()) {
                view.setPadding(0, 0, 0, 0);
            } else if (StatusBarPlugin.isBarsHidden()) {
                view.setPadding(0, 0, 0, imeBottom);
            } else {
                int top = StatusBarPlugin.getCustomPaddingTop() != null ? StatusBarPlugin.getCustomPaddingTop() : 0;
                int bottom = StatusBarPlugin.getCustomPaddingBottom() != null
                        ? Math.max(StatusBarPlugin.getCustomPaddingBottom(), imeBottom)
                        : Math.max(insets.bottom, imeBottom);
                int left = StatusBarPlugin.getCustomPaddingLeft() != null ? StatusBarPlugin.getCustomPaddingLeft() : insets.left;
                int right = StatusBarPlugin.getCustomPaddingRight() != null ? StatusBarPlugin.getCustomPaddingRight() : insets.right;
                view.setPadding(left, top, right, bottom);
            }
            return WindowInsetsCompat.CONSUMED;
        });

        // Permissão de microfone na abertura SÓ fora de TV: na Fire TV/
        // Android TV o diálogo na abertura (sem o usuário pedir voz)
        // trava a primeira tela no controle remoto. Na TV, a permissão
        // é pedida quando a voz é acionada: onPermissionRequest guarda
        // o pedido do WebView e chama requestPermissions do SO; só
        // concede ao WebView depois da resposta. Celular mantém o
        // comportamento atual e também ganha novo pedido após recusa.
        if (!isTelevisionDevice()
                && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.RECORD_AUDIO}, RECORD_AUDIO_REQUEST_CODE);
        }

        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                WebView webView = this.bridge.getWebView();

                // Cloudflare Turnstile (tela de login) exige cookies de terceiros:
                // o iframe challenges.cloudflare.com não conclui o desafio sem eles
                // e o widget fica travado em "Verificando..." para sempre. O WebView
                // do Android bloqueia cookies de terceiros por padrão — habilita aqui.
                CookieManager cookieManager = CookieManager.getInstance();
                cookieManager.setAcceptCookie(true);
                cookieManager.setAcceptThirdPartyCookies(webView, true);

                // Anti-Cache: assegura que o index.html da VPS seja sempre revalidado
                android.webkit.WebSettings webSettings = webView.getSettings();
                webSettings.setCacheMode(android.webkit.WebSettings.LOAD_DEFAULT);

                // Anexa a assinatura da versão nativa ao User-Agent
                try {
                    String baseUa = webSettings.getUserAgentString();
                    android.content.pm.PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
                    long vc = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? pInfo.getLongVersionCode() : pInfo.versionCode;
                    webSettings.setUserAgentString(baseUa + " PlayInfinityApp/" + pInfo.versionName + " (vc:" + vc + ")");
                } catch (Exception ignored) {}

                // BridgeWebChromeClient do Capacitor (não um WebChromeClient
                // cru): preserva <input type="file">, fullscreen nativo de
                // vídeo e o resto do comportamento da bridge. Só a concessão
                // de permissão é nossa: captura de áudio/vídeo apenas pra
                // origem do próprio app (comando de voz via getUserMedia);
                // iframe de terceiro (embed de servidor etc.) recebe deny —
                // antes qualquer origem ganhava qualquer recurso.
                webView.setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
                    @Override
                    public void onPermissionRequest(final PermissionRequest request) {
                        runOnUiThread(() -> {
                            String host = request.getOrigin() != null
                                    ? request.getOrigin().getHost() : null;
                            boolean ownOrigin = "play-infinity.stream".equals(host)
                                    || "localhost".equals(host)
                                    || "127.0.0.1".equals(host);
                            java.util.List<String> allowed = new java.util.ArrayList<>();
                            if (ownOrigin) {
                                for (String resource : request.getResources()) {
                                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)
                                            || PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                                        allowed.add(resource);
                                    }
                                }
                            }
                            if (allowed.isEmpty()) {
                                request.deny();
                            } else if (allowed.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                                    && ContextCompat.checkSelfPermission(MainActivity.this,
                                            Manifest.permission.RECORD_AUDIO)
                                            != PackageManager.PERMISSION_GRANTED) {
                                // Conceder só no WebView não concede no SO:
                                // sem RECORD_AUDIO o Chromium falha calado,
                                // sobretudo na TV (sem pedido no boot) e no
                                // celular após recusa inicial. Guarda este
                                // pedido e pergunta ao sistema agora, no
                                // gesto de usar a voz.
                                if (pendingAudioPermissionRequest != null) {
                                    pendingAudioPermissionRequest.deny();
                                }
                                pendingAudioPermissionRequest = request;
                                pendingAudioPermissionResources =
                                        allowed.toArray(new String[0]);
                                ActivityCompat.requestPermissions(MainActivity.this,
                                        new String[]{Manifest.permission.RECORD_AUDIO},
                                        RECORD_AUDIO_REQUEST_CODE);
                            } else {
                                request.grant(allowed.toArray(new String[0]));
                            }
                        });
                    }
                });

                // Captura downloads no WebView (ex: APK de atualização) e delega para o navegador do Android
                webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
                    try {
                        // Vale pra todos os frames: iframe de terceiro não
                        // pode disparar intent:/market:/tel:/APK externo.
                        // Só download https de host nosso/Play Store sai.
                        android.net.Uri uri = android.net.Uri.parse(url);
                        String scheme = uri.getScheme();
                        String host = uri.getHost();
                        boolean trustedHost = "play-infinity.stream".equals(host)
                                || "play.google.com".equals(host);
                        if (!"https".equalsIgnoreCase(scheme) || !trustedHost
                                || uri.getUserInfo() != null) {
                            return;
                        }
                        android.content.Intent i = new android.content.Intent(
                                android.content.Intent.ACTION_VIEW, uri);
                        i.addCategory(android.content.Intent.CATEGORY_BROWSABLE);
                        startActivity(i);
                    } catch (Exception ignored) {}
                });
            }
        } catch (Exception e) {
            e.printStackTrace();
        }

        try {
            ContextCompat.registerReceiver(
                    this,
                    pipControlReceiver,
                    new IntentFilter(ACTION_PIP_CONTROL),
                    ContextCompat.RECEIVER_NOT_EXPORTED
            );
            pipReceiverRegistered = true;
        } catch (Exception e) {
            e.printStackTrace();
        }

        try {
            // Broadcast protegido do sistema: EXPORTED p/ garantir entrega.
            ContextCompat.registerReceiver(
                    this,
                    audioNoisyReceiver,
                    new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                    ContextCompat.RECEIVER_EXPORTED
            );
            noisyReceiverRegistered = true;
        } catch (Exception e) {
            e.printStackTrace();
        }

        // Voltar preditivo (Android 13+): sem callback próprio, o gesto
        // de voltar pode não passar pelo onBackPressed. O dedupe em
        // handleAndroidBack evita ação dupla se os dois dispararem.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                        android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                        this::handleAndroidBack);
            } catch (Exception ignored) {}
        }
    }

    /**
     * TV de verdade? UiMode television (Android TV/Fire TV declaram),
     * feature leanback ou modelo Fire TV (Build.MODEL AFT<...>).
     * Qualquer sinal basta; celular/tablet não têm nenhum dos três.
     */
    private boolean isTelevisionDevice() {
        try {
            UiModeManager uiModeManager = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
            if (uiModeManager != null
                    && uiModeManager.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) {
                return true;
            }
        } catch (Exception ignored) {}
        try {
            if (getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK)) {
                return true;
            }
        } catch (Exception ignored) {}
        String model = Build.MODEL != null ? Build.MODEL : "";
        return model.startsWith("AFT") && model.length() > 3;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions,
            int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != RECORD_AUDIO_REQUEST_CODE
                || pendingAudioPermissionRequest == null) {
            return;
        }
        PermissionRequest request = pendingAudioPermissionRequest;
        String[] resources = pendingAudioPermissionResources;
        pendingAudioPermissionRequest = null;
        pendingAudioPermissionResources = null;
        boolean granted = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted && resources != null && resources.length > 0) {
            request.grant(resources);
        } else {
            request.deny();
        }
    }

    private void handleAndroidBack() {
        if (!jsBackHandlerReady || bridge == null) {
            super.onBackPressed();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackHandledAtMs < 350) {
            return;
        }
        lastBackHandledAtMs = now;
        try {
            // O JS decide a ordem: overlay/fullscreen -> modal -> home
            // -> minimizar (ver App.tsx + utils/playerShellState).
            bridge.triggerWindowJSEvent("playinfinity:android_back", "{}");
        } catch (Exception e) {
            super.onBackPressed();
        }
    }

    @Override
    public void onBackPressed() {
        handleAndroidBack();
    }

    @Override
    public void onStop() {
        super.onStop();
        // Tela bloqueada / Home sem PiP / chamada em tela cheia: em PiP o
        // activity segue started e onStop NÃO dispara. O JS pausa se
        // estava tocando fora do PiP — sem áudio descontrolado atrás da
        // tela de bloqueio e sem controles.
        try {
            if (bridge != null) {
                // Power com PiP aberto: tela apagada nao e PiP assistivel;
                // sem isInteractive, pausa mesmo em PiP.
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                boolean screenOn = pm == null || pm.isInteractive();
                boolean inPip = isInPictureInPictureMode() && screenOn;
                bridge.triggerWindowJSEvent("playinfinity:app_stopped",
                        "{ \"isPiP\": " + inPip + " }");
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        if (pipReceiverRegistered) {
            try {
                unregisterReceiver(pipControlReceiver);
            } catch (Exception ignored) {}
            pipReceiverRegistered = false;
        }
        if (noisyReceiverRegistered) {
            try {
                unregisterReceiver(audioNoisyReceiver);
            } catch (Exception ignored) {}
            noisyReceiverRegistered = false;
        }
        if (pendingAudioPermissionRequest != null) {
            pendingAudioPermissionRequest.deny();
            pendingAudioPermissionRequest = null;
            pendingAudioPermissionResources = null;
        }
        jsBackHandlerReady = false;
        isVideoPlaying = false;
        super.onDestroy();
    }

    public PictureInPictureParams buildPictureInPictureParams() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return null;
        }

        int controlType = isVideoPlaying ? CONTROL_TYPE_PAUSE : CONTROL_TYPE_PLAY;
        int requestCode = isVideoPlaying ? REQUEST_CODE_PAUSE : REQUEST_CODE_PLAY;
        int iconRes = isVideoPlaying ? R.drawable.ic_pip_pause : R.drawable.ic_pip_play;
        String title = isVideoPlaying ? "Pausar" : "Reproduzir";

        Intent intent = new Intent(ACTION_PIP_CONTROL).setPackage(getPackageName());
        intent.putExtra(EXTRA_CONTROL_TYPE, controlType);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }

        PendingIntent pendingIntent = PendingIntent.getBroadcast(this, requestCode, intent, flags);
        Icon icon = Icon.createWithResource(this, iconRes);
        RemoteAction playPauseAction = new RemoteAction(icon, title, title, pendingIntent);

        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(16, 9))
                .setActions(Collections.singletonList(playPauseAction));

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(isVideoPlaying);
            builder.setSeamlessResizeEnabled(true);
        }

        return builder.build();
    }

    public void refreshPictureInPictureParams() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                PictureInPictureParams params = buildPictureInPictureParams();
                if (params != null) {
                    setPictureInPictureParams(params);
                }
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (isVideoPlaying && !isInPictureInPictureMode()) {
                try {
                    PictureInPictureParams params = buildPictureInPictureParams();
                    if (params != null) {
                        enterPictureInPictureMode(params);
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }
            }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        boolean dismissed = !isInPictureInPictureMode &&
                !getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED);

        if (isInPictureInPictureMode) {
            refreshPictureInPictureParams();
        } else if (dismissed) {
            isVideoPlaying = false;
            refreshPictureInPictureParams();
        }

        try {
            if (this.bridge != null) {
                String data = "{ \"isPiP\": " + isInPictureInPictureMode + ", \"dismissed\": " + dismissed + " }";
                this.bridge.triggerWindowJSEvent("pipModeChanged", data);
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }
}

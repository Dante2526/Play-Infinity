import { useState, useEffect, useRef, useCallback } from 'react';
import {
  isMicrophonePermissionGranted,
  requestMicrophonePermission
} from '../services/voicePermissionService';
import {
  startVoiceCapture,
  isVoiceCaptureSupported,
  pickVoiceSearchQuery,
  VoiceCaptureError,
  type VoiceCaptureHandle
} from '../utils/voiceCapture';

export interface UseVoiceSearchOptions {
  onResult?: (transcript: string) => void;
  lang?: string;
  /**
   * Web Speech nativa primeiro (rápido, igual ao PC). Desligar onde há
   * vídeo tocando atrás da busca (disputa de AudioFocus no Android).
   */
  preferNative?: boolean;
}

/**
 * Busca por voz one-shot (home, TV ao vivo, busca global).
 * Motor: Web Speech com alternativas onde existe; fallback WebAudio +
 * /api/voice-stt onde não existe (ou quando a Web Speech falha por rede) —
 * ver src/utils/voiceCapture.ts. Antes, sem Web Speech o botão nem aparecia.
 */
export function useVoiceSearch({ onResult, lang = 'pt-BR', preferNative = true }: UseVoiceSearchOptions = {}) {
  const [isListening, setIsListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [interimTranscript, setInterimTranscript] = useState('');
  const [alternatives, setAlternatives] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isSupported, setIsSupported] = useState(true);

  const captureRef = useRef<VoiceCaptureHandle | null>(null);
  const onResultRef = useRef(onResult);
  const isListeningRef = useRef(false);
  // Geração da sessão de escuta: parar e recomeçar rápido fazia o finally
  // da captura antiga derrubar isListening da nova (e liberar uma segunda
  // captura concorrente).
  const generationRef = useRef(0);

  useEffect(() => {
    onResultRef.current = onResult;
  }, [onResult]);

  useEffect(() => {
    setIsSupported(isVoiceCaptureSupported());
    return () => {
      generationRef.current += 1;
      captureRef.current?.stop();
      captureRef.current = null;
    };
  }, []);

  const startListening = useCallback(async () => {
    if (isListeningRef.current) return;
    if (!isVoiceCaptureSupported()) {
      setIsSupported(false);
      setError('Busca por voz não suportada neste aparelho.');
      return;
    }

    const generation = ++generationRef.current;
    const isCurrent = () => generationRef.current === generation;
    setError(null);
    setTranscript('');
    setInterimTranscript('');
    setAlternatives([]);
    isListeningRef.current = true;
    setIsListening(true);

    // Garante permissão sem reabrir getUserMedia a cada toque quando já concedida
    if (!isMicrophonePermissionGranted()) {
      const granted = await requestMicrophonePermission();
      if (!isCurrent()) return;
      if (!granted && !isMicrophonePermissionGranted()) {
        setError('Permissão de microfone negada. Permita o microfone nas configurações do app.');
        isListeningRef.current = false;
        setIsListening(false);
        return;
      }
    }
    if (!isListeningRef.current || !isCurrent()) return; // cancelado enquanto pedia permissão

    const capture = startVoiceCapture({
      lang,
      maxAlternatives: 5,
      // Busca one-shot sem vídeo tocando: se o STT cair por rede, a Web
      // Speech nativa é fallback honesto também no mobile. Com vídeo atrás
      // (preferNative=false, ex. TV ao vivo) o fallback nativo também fica
      // desligado pra não disputar AudioFocus.
      allowNativeFallback: preferNative,
      preferNative,
      onInterim: (text) => { if (isCurrent()) setInterimTranscript(text); }
    });
    captureRef.current = capture;

    try {
      const alts = await capture.promise;
      if (!isCurrent()) return;
      setAlternatives(alts);
      const query = pickVoiceSearchQuery(alts);
      setInterimTranscript('');
      if (query) {
        setTranscript(query);
        onResultRef.current?.(query);
      } else {
        setError('Nenhuma voz detectada. Tente falar novamente mais próximo ao microfone.');
      }
    } catch (err) {
      if (!isCurrent()) return;
      setInterimTranscript('');
      if (err instanceof VoiceCaptureError) {
        if (err.code === 'not-allowed') {
          setError('Permissão de microfone negada. Permita o acesso nas configurações do navegador.');
        } else if (err.code === 'no-speech') {
          setError('Nenhuma voz detectada. Tente falar novamente mais próximo ao microfone.');
        } else if (err.code === 'network') {
          setError('Erro de conexão ao processar voz.');
        } else if (err.code === 'unsupported') {
          setIsSupported(false);
          setError('Busca por voz não suportada neste aparelho.');
        }
        // 'aborted' = usuário tocou para parar: sem erro.
      } else {
        setError('Não foi possível reconhecer o áudio. Tente novamente.');
      }
    } finally {
      if (captureRef.current === capture) captureRef.current = null;
      if (isCurrent()) {
        isListeningRef.current = false;
        setIsListening(false);
      }
    }
  }, [lang, preferNative]);

  const stopListening = useCallback(() => {
    generationRef.current += 1;
    isListeningRef.current = false;
    captureRef.current?.stop();
    setIsListening(false);
    setInterimTranscript('');
  }, []);

  const toggleListening = useCallback(() => {
    if (isListeningRef.current) {
      stopListening();
    } else {
      void startListening();
    }
  }, [startListening, stopListening]);

  return {
    isListening,
    transcript,
    interimTranscript,
    alternatives,
    error,
    isSupported,
    startListening,
    stopListening,
    toggleListening,
    clearError: () => setError(null)
  };
}

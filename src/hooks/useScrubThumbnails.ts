import { useEffect, useRef, useState } from "react";
import type React from "react";
import {
  SCRUB_DWELL_MS,
  SCRUB_FAILURE_RETRY_MS,
  SCRUB_REQUEST_TYPE,
  scrubBucketCenterTime,
  scrubBucketForTime,
  shouldRequestScrubThumbnail,
  validateScrubThumbnailResponse,
} from "../components/player/scrubThumbnails";

// Frame REAL da prévia do scrub, pedido ao wrapper same-origin.
//
// - Só pede com dwell (~250ms) no bucket e quando o bucket muda:
//   arrastar rápido pela timeline não gera rajada de capturas.
// - 1 captura por vez é do iframe (fila só do último pedido); aqui
//   cada pedido tem requestId e expira sozinho se o iframe descartar
//   o pendente ou não tiver o script (WatchPlay/fallback terceiro).
// - Resposta só vale vinda do iframe atual (event.source), com
//   requestId emitido, bucket conferindo e dataUrl JPEG dentro do teto.
// - Cache por bucket; falha retenta só após SCRUB_FAILURE_RETRY_MS.
// - Reset total ao trocar título/episódio/servidor (identityKey).
// - saveData/2G detectável: nem pede (fica o still ilustrativo).
// O pedido vai direto ao contentWindow (não pelo sendCommand da skin,
// que ecoa em window e adiciona variantes p/ embeds externos).

interface UseScrubThumbnailsOptions {
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  /** Tempo apontado (hover ou arraste); null = sem prévia. */
  targetTime: number | null;
  duration: number;
  /** Título/episódio/servidor atuais; troca zera cache e pedidos. */
  identityKey: string;
  enabled: boolean;
}

const REQUEST_EXPIRY_MS = 5000;
/** Teto de frames retidos: bucket de 10s num filme de 2h = 720
 * dataUrls (até 180k chars cada) se o usuário varrer a timeline.
 * LRU de 36 (~6min de timeline) cobre o vai-e-volta do scrub. */
export const SCRUB_THUMBNAIL_CACHE_MAX = 36;

export function useScrubThumbnails({
  iframeRef,
  targetTime,
  duration,
  identityKey,
  enabled,
}: UseScrubThumbnailsOptions) {
  const [realByBucket, setRealByBucket] = useState<Record<number, string>>({});
  const cacheRef = useRef<Map<number, string>>(new Map());
  const failedAtRef = useRef<Map<number, number>>(new Map());
  const issuedRef = useRef<Map<string, number>>(new Map());
  const expiryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const counterRef = useRef(0);
  const lastBucketRef = useRef<number | null>(null);

  // Troca de título/episódio/servidor: nada do anterior pode aparecer.
  useEffect(() => {
    cacheRef.current.clear();
    failedAtRef.current.clear();
    issuedRef.current.clear();
    expiryTimersRef.current.forEach((timer) => clearTimeout(timer));
    expiryTimersRef.current.clear();
    lastBucketRef.current = null;
    setRealByBucket({});
  }, [identityKey]);

  // Respostas do iframe (validadas contra os pedidos emitidos).
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      const response = validateScrubThumbnailResponse(event.data, issuedRef.current);
      if (!response) return;
      issuedRef.current.delete(response.requestId);
      const timer = expiryTimersRef.current.get(response.requestId);
      if (timer) {
        clearTimeout(timer);
        expiryTimersRef.current.delete(response.requestId);
      }
      if (response.ok && response.dataUrl) {
        if (cacheRef.current.has(response.bucket)) cacheRef.current.delete(response.bucket);
        cacheRef.current.set(response.bucket, response.dataUrl);
        const evicted: number[] = [];
        while (cacheRef.current.size > SCRUB_THUMBNAIL_CACHE_MAX) {
          const oldest = cacheRef.current.keys().next().value as number;
          cacheRef.current.delete(oldest);
          evicted.push(oldest);
        }
        failedAtRef.current.delete(response.bucket);
        setRealByBucket((prev) => {
          if (prev[response.bucket] === response.dataUrl && evicted.length === 0) return prev;
          const next = { ...prev, [response.bucket]: response.dataUrl as string };
          for (const bucket of evicted) delete next[bucket];
          return next;
        });
      } else {
        failedAtRef.current.set(response.bucket, Date.now());
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [iframeRef]);

  const bucket = enabled && duration > 0 ? scrubBucketForTime(targetTime) : null;

  // Pedido com dwell: só quando o bucket muda e o ponteiro para nele.
  useEffect(() => {
    if (bucket === null) {
      lastBucketRef.current = null;
      return;
    }
    if (bucket === lastBucketRef.current) return;
    lastBucketRef.current = bucket;
    if (cacheRef.current.has(bucket)) return;
    const failedAt = failedAtRef.current.get(bucket);
    if (failedAt && Date.now() - failedAt < SCRUB_FAILURE_RETRY_MS) return;
    // Já há pedido vivo p/ este bucket (em captura ou na fila do iframe).
    for (const issuedBucket of issuedRef.current.values()) {
      if (issuedBucket === bucket) return;
    }
    const connection = (navigator as any)?.connection;
    if (!shouldRequestScrubThumbnail(connection)) return;

    const timer = setTimeout(() => {
      if (cacheRef.current.has(bucket)) return;
      const frame = iframeRef.current;
      const frameWindow = frame?.contentWindow;
      if (!frame || !frameWindow) return;
      counterRef.current += 1;
      const requestId = `scrub-${counterRef.current}-${bucket}`;
      issuedRef.current.set(requestId, bucket);
      const expiry = setTimeout(() => {
        // Iframe descartou o pendente, não tem o script ou estourou o
        // timeout dele: expira sem marcar falha (retenta num próximo
        // dwell neste bucket).
        issuedRef.current.delete(requestId);
        expiryTimersRef.current.delete(requestId);
        if (lastBucketRef.current === bucket && !cacheRef.current.has(bucket)) {
          lastBucketRef.current = null;
        }
      }, REQUEST_EXPIRY_MS);
      expiryTimersRef.current.set(requestId, expiry);
      try {
        // targetOrigin "*" de propósito: wrapper com CSP sandbox
        // (watch/myembed) roda em origem opaca ("null") e postMessage
        // endereçado à origem real do frame nunca é entregue. O
        // payload não carrega segredo (bucket/time/requestId) e a
        // confiança vem da validação: o iframe só aceita pedido do
        // window.parent com requestId bem-formado, e aqui a resposta
        // só vale do contentWindow atual com requestId emitido.
        frameWindow.postMessage(
          {
            type: SCRUB_REQUEST_TYPE,
            bucket,
            time: scrubBucketCenterTime(bucket),
            requestId,
          },
          "*",
        );
      } catch {
        issuedRef.current.delete(requestId);
        clearTimeout(expiry);
        expiryTimersRef.current.delete(requestId);
      }
    }, SCRUB_DWELL_MS);
    return () => clearTimeout(timer);
  }, [bucket, iframeRef, identityKey]);

  // Limpeza dos timers de expiração ao desmontar.
  useEffect(() => {
    const timers = expiryTimersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const realThumbnail =
    bucket !== null ? realByBucket[bucket] ?? null : null;

  return { realThumbnail, realBucket: bucket };
}

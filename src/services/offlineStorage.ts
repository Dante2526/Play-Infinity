/**
 * offlineStorage.ts — Armazena blobs de vídeos baixados pra reprodução offline.
 *
 * Dois modos:
 * - WEB (browser): usa IndexedDB (persiste entre sessões, suporta blobs grandes)
 * - CAPACITOR (mobile nativo): usa @capacitor/filesystem pra salvar o arquivo
 *   no diretório Data do app, e converte o caminho pra URL acessível no webview
 *   via Capacitor.convertFileSrc().
 *
 * Em ambos os modos, o "Reproduzir" na DownloadsPage lê do storage offline
 * e toca o vídeo sem re-fetch do backend.
 */

import { Capacitor } from "@capacitor/core";
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";

// IndexedDB só roda no browser; no Capacitor nativo usamos Filesystem
const DB_NAME = "playinfinity_offline";
const STORE_NAME = "video_blobs";
const DB_VERSION = 1;

function isNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("timestamp", "timestamp", { unique: false });
      }
    };
  });
}

export interface StoredBlob {
  id: string;
  blob: Blob;
  timestamp: number;
  size: number;
  type: string;
  fileName: string;
  // NOVO: no Capacitor nativo, guardamos o URI do arquivo em vez do blob
  fileUri?: string;
  webviewUrl?: string;
}

/**
 * Salva um blob offline.
 * - Em Capacitor nativo: escreve o arquivo no diretório Data do app
 *   e retorna o webviewUrl (acessível via <video src=...>)
 * - Em web: salva o blob direto no IndexedDB
 */
export async function saveBlob(
  id: string,
  blob: Blob,
  fileName: string
): Promise<void> {
  if (isNative()) {
    return saveBlobNative(id, blob, fileName);
  }
  return saveBlobWeb(id, blob, fileName);
}

async function saveBlobWeb(
  id: string,
  blob: Blob,
  fileName: string
): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const item: StoredBlob = {
        id,
        blob,
        fileName,
        timestamp: Date.now(),
        size: blob.size,
        type: blob.type || "video/mp4",
      };
      const req = store.put(item);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch (err) {
    console.warn("[offlineStorage] Erro ao salvar blob (web):", err);
    throw err;
  }
}

/**
 * Em Capacitor nativo: escreve o arquivo no Filesystem em chunks de 3MB
 * (evita OOM/RangeError no V8 e na bridge Java ao converter vídeos grandes para base64).
 * Caminho: Directory.Data/downloads/<safeId>_<safeFileName>
 * Converte o caminho pra webviewUrl usando Capacitor.convertFileSrc.
 */
async function saveBlobNative(
  id: string,
  blob: Blob,
  fileName: string
): Promise<void> {
  try {
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeFileName = (fileName || `${safeId}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = `downloads/${safeId}_${safeFileName}`;

    // Multiplo de 3 bytes (3 MB) para alinhamento exato de blocos base64 no appendFile
    const CHUNK_SIZE = 3 * 1024 * 1024;
    let offset = 0;
    let isFirstChunk = true;

    while (offset < blob.size || isFirstChunk) {
      const slice = blob.slice(offset, offset + CHUNK_SIZE);
      const chunkBase64 = await blobToBase64(slice);

      if (isFirstChunk) {
        await Filesystem.writeFile({
          path: filePath,
          data: chunkBase64,
          directory: Directory.Data,
          recursive: true,
        });
        isFirstChunk = false;
      } else {
        await Filesystem.appendFile({
          path: filePath,
          data: chunkBase64,
          directory: Directory.Data,
        });
      }

      offset += CHUNK_SIZE;
    }

    // Pega o URI do arquivo e converte pra URL acessível no webview
    const uriResult = await Filesystem.getUri({
      directory: Directory.Data,
      path: filePath,
    });

    const fileUri = uriResult.uri;
    const webviewUrl = Capacitor.convertFileSrc(fileUri);

    // Salva um registro leve no IndexedDB também (sem o blob, só metadados)
    // pra poder listar/excluir como os outros blobs
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const item: StoredBlob = {
          id,
          blob: new Blob(), // placeholder vazio — o conteúdo tá no filesystem
          fileName,
          timestamp: Date.now(),
          size: blob.size,
          type: blob.type || "video/mp4",
          fileUri,
          webviewUrl,
        };
        const req = store.put(item);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      });
    } catch (e) {
      console.warn("[offlineStorage] IndexedDB fallback falhou (ok em mobile):", e);
    }

    console.log(`[offlineStorage] Blob salvo no filesystem nativo: ${fileUri}`);
    console.log(`[offlineStorage] WebView URL: ${webviewUrl}`);
  } catch (err) {
    console.warn("[offlineStorage] Erro ao salvar blob no Filesystem nativo, fazendo fallback para IndexedDB:", err);
    return saveBlobWeb(id, blob, fileName);
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      // remove o prefixo "data:video/mp4;base64,"
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * Lê um blob/registro salvo.
 * - Em Capacitor nativo: retorna registro com webviewUrl (não o blob em si)
 *   porque o conteúdo tá no filesystem; o VideoPlayer usa webviewUrl direto
 * - Em web: retorna o registro completo com blob
 */
/**
 * Registro íntegro p/ tocar offline? Web: blob presente com o tamanho
 * gravado (truncado/corrompido não toca). Nativo: arquivo existe com
 * o tamanho gravado (`nativeFileSize` do stat; null = sumiu). Sem
 * esta checagem, arquivo apagado pelo SO/usuário ou download parcial
 * virava webviewUrl morta e o player não caía p/ o fallback online.
 */
export function isStoredBlobIntact(
  record: StoredBlob | null | undefined,
  nativeFileSize?: number | null,
): boolean {
  if (!record) return false;
  const expected = Number(record.size) || 0;
  if (record.webviewUrl || record.fileUri) {
    if (nativeFileSize === undefined) return true; // sem stat: não condena
    if (nativeFileSize === null || nativeFileSize <= 0) return false;
    return expected <= 0 || nativeFileSize === expected;
  }
  const blobSize = record.blob?.size ?? 0;
  if (blobSize <= 1024) return false;
  return expected <= 0 || blobSize === expected;
}

export async function getBlob(id: string): Promise<StoredBlob | null> {
  try {
    const db = await openDB();
    const record = await new Promise<StoredBlob | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
    if (!record) return null;
    if ((record.webviewUrl || record.fileUri) && isNative()) {
      // Confere o arquivo nativo (mesmo caminho determinístico do save):
      // sumiu/truncou => null p/ o chamador cair no streaming online.
      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
      const safeFileName = (record.fileName || `${safeId}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
      let nativeFileSize: number | null = null;
      try {
        const stat = await Filesystem.stat({
          path: `downloads/${safeId}_${safeFileName}`,
          directory: Directory.Data,
        });
        nativeFileSize = Number(stat?.size);
        if (!Number.isFinite(nativeFileSize)) nativeFileSize = null;
      } catch {
        nativeFileSize = null;
      }
      if (!isStoredBlobIntact(record, nativeFileSize)) {
        console.warn(`[offlineStorage] Download offline inválido (arquivo ausente/truncado): ${id}`);
        return null;
      }
      return record;
    }
    // Registro nativo lido fora do app: blob é placeholder vazio e a
    // webviewUrl não resolve — inválido aqui, fallback online assume.
    const intact = (record.webviewUrl || record.fileUri)
      ? isStoredBlobIntact(record, null)
      : isStoredBlobIntact(record);
    if (!intact) {
      console.warn(`[offlineStorage] Download offline inválido (blob ausente/truncado): ${id}`);
      return null;
    }
    return record;
  } catch (err) {
    console.warn("[offlineStorage] Erro ao ler blob:", err);
    return null;
  }
}

/**
 * Remove um blob salvo.
 * - Em Capacitor nativo: deleta o arquivo do filesystem E o registro do IndexedDB
 * - Em web: deleta só do IndexedDB (o blob tava lá)
 */
export async function deleteBlob(id: string): Promise<void> {
  // Primeiro lê o registro pra saber o filePath (se for native)
  const stored = await getBlob(id);
  if (stored?.fileUri) {
    try {
      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
      const safeFileName = (stored.fileName || `${safeId}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = `downloads/${safeId}_${safeFileName}`;
      await Filesystem.deleteFile({
        path: filePath,
        directory: Directory.Data,
      });
      console.log(`[offlineStorage] Arquivo deletado do filesystem: ${filePath}`);
    } catch (err: any) {
      console.warn("[offlineStorage] Erro ao deletar arquivo do filesystem:", err?.message || err);
    }
  }

  // Deleta o registro do IndexedDB (tanto web quanto native)
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch (err) {
    console.warn("[offlineStorage] Erro ao deletar blob:", err);
  }
}

/**
 * Lista todos os IDs de blobs armazenados.
 */
export async function listBlobIds(): Promise<string[]> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAllKeys();
      req.onsuccess = () => resolve(req.result as string[]);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch (err) {
    return [];
  }
}

/**
 * Remove TODOS os blobs offline armazenados (arquivos do Filesystem nativo + IndexedDB).
 */
export async function clearAllBlobs(): Promise<void> {
  try {
    const ids = await listBlobIds();
    await Promise.all(ids.map((id) => deleteBlob(id).catch(() => {})));
  } catch (err) {
    console.warn("[offlineStorage] Erro ao limpar todos os blobs:", err);
  }
}

/**
 * Estima uso total do storage (em bytes). Retorna 0 se não suportado.
 */
export async function getStorageEstimate(): Promise<{ usage: number; quota: number }> {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage || 0, quota: est.quota || 0 };
    }
  } catch {}
  return { usage: 0, quota: 0 };
}

// Re-exporta o Capacitor.isNativePlatform pra conveniência
export { isNative };


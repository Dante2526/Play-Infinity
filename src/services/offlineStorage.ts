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

export interface SaveBlobOptions {
  /** Geração do download (downloadService): arquivo físico único por
   *  geração, para re-download falho não truncar o offline válido. */
  generation?: number;
  /** false = supersedido/removido: não commita metadados, limpa o
   *  próprio arquivo e devolve false sem tocar no registro vigente. */
  isCurrent?: () => boolean;
}

function safeIdOf(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function safeFileNameOf(id: string, fileName: string): string {
  return (fileName || `${safeIdOf(id)}.mp4`).replace(/[^a-zA-Z0-9._-]/g, "_");
}

function nativeFilePath(id: string, fileName: string): string {
  return `downloads/${safeIdOf(id)}_${safeFileNameOf(id, fileName)}`;
}

async function deleteNativeFile(path: string): Promise<void> {
  try {
    await Filesystem.deleteFile({ path, directory: Directory.Data });
  } catch {}
}

/** Registro cru do IndexedDB (sem checagem de integridade). */
async function readRawRecord(id: string): Promise<StoredBlob | null> {
  try {
    const db = await openDB();
    return await new Promise<StoredBlob | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    return null;
  }
}

async function putRecord(item: StoredBlob, isCurrent?: () => boolean): Promise<boolean> {
  const db = await openDB();
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    // Checa a geração dentro da transação, colado no put.
    if (isCurrent && !isCurrent()) {
      try { tx.abort(); } catch {}
      resolve(false);
      return;
    }
    const req = store.put(item);
    req.onerror = () => reject(req.error);
    // Sucesso só no COMMIT: put ok + abort no commit (quota) resolvia
    // true, o arquivo anterior era apagado e os metadados voltavam
    // apontando p/ ele — offline válido perdido.
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transação offline abortada"));
  });
}

/**
 * Salva um blob offline. Retorna true só se os metadados commitaram —
 * falha de metadados NUNCA marca sucesso. false = geração supersedida/
 * removida durante a gravação (nada foi tocado no registro vigente).
 * - Em Capacitor nativo: arquivo próprio da geração no diretório Data;
 *   o offline anterior só é apagado depois do commit do novo.
 * - Em web: blob direto no IndexedDB (put atômico preserva o anterior
 *   se falhar).
 */
export async function saveBlob(
  id: string,
  blob: Blob,
  fileName: string,
  options?: SaveBlobOptions,
): Promise<boolean> {
  if (isNative()) {
    return saveBlobNative(id, blob, fileName, options);
  }
  return saveBlobWeb(id, blob, fileName, options);
}

async function saveBlobWeb(
  id: string,
  blob: Blob,
  fileName: string,
  options?: SaveBlobOptions,
): Promise<boolean> {
  if (options?.isCurrent && !options.isCurrent()) return false;
  try {
    return await putRecord(
      {
        id,
        blob,
        fileName,
        timestamp: Date.now(),
        size: blob.size,
        type: blob.type || "video/mp4",
      },
      options?.isCurrent,
    );
  } catch (err) {
    console.warn("[offlineStorage] Erro ao salvar blob (web):", err);
    throw err;
  }
}

/**
 * Em Capacitor nativo: escreve o arquivo no Filesystem em chunks de 3MB
 * (evita OOM/RangeError no V8 e na bridge Java ao converter vídeos grandes para base64).
 * Caminho: Directory.Data/downloads/<safeId>_<nome>.g<geração>.mp4 —
 * único por geração; metadados apontam para ele só após escrita íntegra.
 */
async function saveBlobNative(
  id: string,
  blob: Blob,
  fileName: string,
  options?: SaveBlobOptions,
): Promise<boolean> {
  const previous = await readRawRecord(id);
  const baseName = safeFileNameOf(id, fileName);
  const dot = baseName.lastIndexOf(".");
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
  const ext = dot > 0 ? baseName.slice(dot) : ".mp4";
  // Único também entre reinícios do app: a geração é um contador em
  // memória que zera no boot — só "g1" reusava o caminho do offline
  // válido anterior e a escrita nova o truncava antes de provar sucesso.
  const generationTag = `g${options?.generation ?? 0}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const storedFileName = `${stem}.${generationTag}${ext}`;
  const filePath = nativeFilePath(id, storedFileName);
  const previousPath = previous && (previous.fileUri || previous.webviewUrl)
    ? nativeFilePath(id, previous.fileName || `${safeIdOf(id)}.mp4`)
    : null;

  try {
    // Multiplo de 3 bytes (3 MB) para alinhamento exato de blocos base64 no appendFile
    const CHUNK_SIZE = 3 * 1024 * 1024;
    let offset = 0;
    let isFirstChunk = true;

    // Pipeline de 1 chunk: converte o próximo p/ base64 enquanto o
    // atual grava na bridge — CPU e IO sobrepostos, ordem intacta.
    let nextChunkBase64: Promise<string> | null = blobToBase64(
      blob.slice(0, CHUNK_SIZE),
    );
    while (offset < blob.size || isFirstChunk) {
      if (options?.isCurrent && !options.isCurrent()) {
        await deleteNativeFile(filePath);
        return false;
      }
      const chunkBase64 = await nextChunkBase64!;
      const nextOffset = offset + CHUNK_SIZE;
      nextChunkBase64 = nextOffset < blob.size
        ? blobToBase64(blob.slice(nextOffset, nextOffset + CHUNK_SIZE))
        : null;
      // Falha do prefetch só importa quando ele virar o chunk atual.
      nextChunkBase64?.catch(() => {});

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

    // Escrita íntegra provada antes de apontar metadados para o arquivo.
    const stat = await Filesystem.stat({ path: filePath, directory: Directory.Data });
    if (Number(stat?.size) !== blob.size) {
      await deleteNativeFile(filePath);
      throw Object.assign(
        new Error(`arquivo gravado truncado: ${stat?.size} != ${blob.size}`),
        { noFallback: true },
      );
    }

    const uriResult = await Filesystem.getUri({
      directory: Directory.Data,
      path: filePath,
    });
    const fileUri = uriResult.uri;
    const webviewUrl = Capacitor.convertFileSrc(fileUri);

    if (options?.isCurrent && !options.isCurrent()) {
      await deleteNativeFile(filePath);
      return false;
    }

    // Metadados são o commit: se falharem, o arquivo novo é apagado, o
    // registro anterior segue valendo e o erro sobe (sem "sucesso").
    let committed: boolean;
    try {
      committed = await putRecord(
        {
          id,
          blob: new Blob(), // placeholder vazio — o conteúdo tá no filesystem
          fileName: storedFileName,
          timestamp: Date.now(),
          size: blob.size,
          type: blob.type || "video/mp4",
          fileUri,
          webviewUrl,
        },
        options?.isCurrent,
      );
    } catch (metaErr) {
      await deleteNativeFile(filePath);
      throw Object.assign(
        metaErr instanceof Error ? metaErr : new Error("falha ao gravar metadados offline"),
        { noFallback: true },
      );
    }
    if (!committed) {
      await deleteNativeFile(filePath);
      return false;
    }

    // Commit feito: o arquivo da geração anterior vira órfão, apaga.
    if (previousPath && previousPath !== filePath) {
      await deleteNativeFile(previousPath);
    }
    console.log(`[offlineStorage] Blob salvo no filesystem nativo: ${fileUri}`);
    return true;
  } catch (err: any) {
    if (err?.noFallback) throw err;
    if (options?.isCurrent && !options.isCurrent()) {
      await deleteNativeFile(filePath);
      return false;
    }
    console.warn("[offlineStorage] Erro ao salvar blob no Filesystem nativo, fazendo fallback para IndexedDB:", err);
    const committed = await saveBlobWeb(id, blob, fileName, options);
    // Fallback commitou: limpa o parcial nativo e o arquivo anterior.
    await deleteNativeFile(filePath);
    if (committed && previousPath && previousPath !== filePath) {
      await deleteNativeFile(previousPath);
    }
    return committed;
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
 * - Em Capacitor nativo: deleta o arquivo do filesystem E o registro do
 *   IndexedDB. Sem registro (metadados perdidos), varre a pasta pelo
 *   prefixo do id e apaga o físico mesmo assim — órfão não fica.
 * - Em web: deleta só do IndexedDB (o blob tava lá).
 * Se um registro MAIS NOVO surgir durante a deleção (re-download),
 * ele não é apagado: a remoção do IndexedDB compara com o registro
 * capturado no início, dentro da mesma transação.
 */
export async function deleteBlob(id: string): Promise<void> {
  const stored = await readRawRecord(id);

  if (isNative()) {
    if (stored && (stored.fileUri || stored.webviewUrl)) {
      await deleteNativeFile(nativeFilePath(id, stored.fileName || `${safeIdOf(id)}.mp4`));
    } else if (!stored) {
      // Sem metadados: o físico pode existir órfão (save interrompido,
      // registro perdido). Varre downloads/ pelo prefixo deste id.
      try {
        const listing = await Filesystem.readdir({
          path: "downloads",
          directory: Directory.Data,
        });
        const prefix = `${safeIdOf(id)}_`;
        for (const entry of listing.files || []) {
          const name = typeof entry === "string" ? entry : entry?.name;
          if (name && name.startsWith(prefix)) {
            await deleteNativeFile(`downloads/${name}`);
          }
        }
      } catch {
        // Pasta inexistente = nada físico para apagar.
      }
    }
  }

  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const current = getReq.result as StoredBlob | undefined;
        const unchanged = !current ||
          (!!stored &&
            current.timestamp === stored.timestamp &&
            current.fileName === stored.fileName);
        if (!unchanged) {
          // Registro novo de um re-download: não é o que foi removido.
          resolve();
          return;
        }
        const delReq = store.delete(id);
        delReq.onsuccess = () => resolve();
        delReq.onerror = () => reject(delReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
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
 * Remove TODOS os blobs offline: arquivos físicos da pasta downloads/
 * (inclusive órfãos sem registro) + todos os registros do IndexedDB.
 */
export async function clearAllBlobs(): Promise<void> {
  if (isNative()) {
    try {
      const listing = await Filesystem.readdir({
        path: "downloads",
        directory: Directory.Data,
      });
      for (const entry of listing.files || []) {
        const name = typeof entry === "string" ? entry : entry?.name;
        if (name) await deleteNativeFile(`downloads/${name}`);
      }
    } catch {
      // Pasta inexistente: segue para limpar os registros.
    }
  }
  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const req = tx.objectStore(STORE_NAME).clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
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


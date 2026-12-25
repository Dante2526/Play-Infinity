/**
 * Geometria do zoom focal do leitor HQ/mangá.
 *
 * O ponto do conteúdo que está entre os dedos (pinça), sob o toque
 * (toque duplo) ou no centro da tela (botões/teclado) tem que ficar
 * exatamente ali depois que o layout cresce/encolhe. Pra isso o foco
 * é guardado como fração (fx, fy) do retângulo REAL do conteúdo
 * exibido — não como scroll + centro escalados, que erravam por
 * três motivos: o padding fixo do palco não escala junto, a margem
 * de centralização (mx-auto) muda com o zoom e, no horizontal em
 * 100%, a imagem vem com letterbox dentro da folha (object-contain).
 * Medindo o retângulo exibido antes e depois, padding, margem e
 * letterbox entram na conta sozinhos.
 */

export interface FocalRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FocalPoint {
  /** Fração horizontal do ponto dentro do conteúdo exibido. */
  fx: number;
  /** Fração vertical do ponto dentro do conteúdo exibido. */
  fy: number;
}

/**
 * Retângulo da imagem de fato exibida dentro da caixa do <img> com
 * object-contain: sem tamanho natural conhecido, a caixa inteira.
 */
export function displayedImageRect(
  box: FocalRect,
  naturalWidth: number,
  naturalHeight: number,
): FocalRect {
  if (!(naturalWidth > 0) || !(naturalHeight > 0) || box.width <= 0 || box.height <= 0) {
    return { ...box };
  }
  const scale = Math.min(box.width / naturalWidth, box.height / naturalHeight);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  };
}

/** Fração do conteúdo sob o ponto (clientX, clientY); null sem retângulo válido. */
export function captureFocalPoint(
  rect: FocalRect | null,
  clientX: number,
  clientY: number,
): FocalPoint | null {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return {
    fx: (clientX - rect.left) / rect.width,
    fy: (clientY - rect.top) / rect.height,
  };
}

/**
 * Quanto somar em scrollLeft/scrollTop, já com o layout novo medido,
 * pra o ponto focal voltar pra baixo do centro atual dos dedos
 * (ou do toque/centro da tela). Centro atual, não o do início do
 * gesto: se os dedos andam durante a pinça, o conteúdo acompanha.
 */
export function focalScrollDelta(
  rect: FocalRect | null,
  focal: FocalPoint,
  centerX: number,
  centerY: number,
): { dx: number; dy: number } {
  if (!rect || rect.width <= 0 || rect.height <= 0) return { dx: 0, dy: 0 };
  return {
    dx: rect.left + focal.fx * rect.width - centerX,
    dy: rect.top + focal.fy * rect.height - centerY,
  };
}

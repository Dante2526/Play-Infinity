/**
 * Interpretador de comandos de voz em português para o player (Play Infinity).
 * Suporta o wake-word "Infinity" ou comandos diretos.
 *
 * Vocabulário: play/pause, próximo episódio, episódio N, pular abertura,
 * volume, mudo direcional (mutar ≠ desmutar), seek livre ("volta 30
 * segundos", "avança dois minutos", números por extenso), "vai pra metade",
 * tela cheia, mini-player, proporção, legenda on/off, áudio
 * dublado/legendado, velocidade (0.5/1/1.5/2x) e fechar o player.
 */

export type PlayerVoiceAction =
  | 'PLAY'
  | 'PAUSE'
  | 'NEXT_EPISODE'
  | 'GO_TO_EPISODE'
  | 'SKIP_INTRO'
  | 'VOLUME_UP'
  | 'VOLUME_DOWN'
  | 'MUTE'
  | 'UNMUTE'
  | 'SEEK_FORWARD'
  | 'SEEK_REWIND'
  | 'SEEK_TO_FRACTION'
  | 'FULLSCREEN'
  | 'EXIT_FULLSCREEN'
  | 'MINI_PLAYER'
  | 'EXIT_MINI_PLAYER'
  | 'ASPECT_RATIO'
  | 'SUBTITLES_ON'
  | 'SUBTITLES_OFF'
  | 'AUDIO_DUBBED'
  | 'AUDIO_SUBTITLED'
  | 'SET_SPEED'
  | 'CLOSE_PLAYER';

export interface ParsedVoiceCommand {
  action: PlayerVoiceAction;
  label: string;
  matchedText: string;
  /** SEEK_FORWARD/SEEK_REWIND: magnitude em segundos (sempre positiva). */
  seekSeconds?: number;
  /** SEEK_TO_FRACTION: fração da duração (0 = começo, 0.5 = metade). */
  seekFraction?: number;
  /** GO_TO_EPISODE: número do episódio pedido. */
  episode?: number;
  /** SET_SPEED: taxa de reprodução (0.5 | 1 | 1.5 | 2). */
  playbackRate?: number;
  /** Confiança da hipótese do STT que gerou o comando, quando conhecida. */
  confidence?: number;
}

/**
 * Limiar mínimo de confiança do STT por ação. Ações destrutivas/que trocam
 * o conteúdo (fechar, próximo episódio, ir para episódio N) exigem mais;
 * as demais aceitam hipóteses mais fracas. Confiança ausente ou 0 (comum
 * no Android/interim, onde o motor não reporta) é tratada como
 * desconhecida e NÃO bloqueia — só rejeita quando há um valor conhecido
 * abaixo do limiar.
 */
export const VOICE_CONFIDENCE_THRESHOLDS: Partial<Record<PlayerVoiceAction, number>> = {
  CLOSE_PLAYER: 0.65,
  NEXT_EPISODE: 0.6,
  GO_TO_EPISODE: 0.6,
  AUDIO_DUBBED: 0.5,
  AUDIO_SUBTITLED: 0.5,
};
export const DEFAULT_VOICE_CONFIDENCE_THRESHOLD = 0.35;

export function minConfidenceForAction(action: PlayerVoiceAction): number {
  return VOICE_CONFIDENCE_THRESHOLDS[action] ?? DEFAULT_VOICE_CONFIDENCE_THRESHOLD;
}

export function meetsConfidenceThreshold(action: PlayerVoiceAction, confidence?: number): boolean {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence <= 0) return true;
  return confidence >= minConfidenceForAction(action);
}

const STRICT_WAKE_PATTERN =
  '\\b(infinity|infinite|infiniti|infinit|enfinete|infinete|inffinity|ifinity|ifiniti|efinity|efiniti|afiniti|affinity|finiti|finity|vinity|viniti|piniti|miniti|minity|onfinity|unfiniti|in\\s+finit[yiwue]*|em\\s+finit[yiwue]*|um\\s+finit[yiwue]*)\\b';
const STRICT_WAKE_WORD_REGEX = new RegExp(STRICT_WAKE_PATTERN, 'i');
const STRICT_WAKE_GLOBAL_REGEX = new RegExp(STRICT_WAKE_PATTERN, 'gi');
const STANDALONE_STRICT_WAKE_REGEX = new RegExp(
  `^(?:(?:ei|oi|hey|ok|ola)\\s+)?${STRICT_WAKE_PATTERN}$`,
  'i'
);

// Palavras existentes em português ("infinito", "infinita", "infinidade") ou quase-homófonas ("finito", "finita", "finite")
// só acordam o assistente quando seguidas diretamente por um comando curto.
// Palavras isoladas só acordam se forem "infinito/infinita/infinitos/infinitas/infinidade".
const PT_TRANSLATED_WAKE_REGEX = /\b(infinito|infinita|infinitos|infinitas|infinidade|finito|finita|finite)\b/gi;
const PT_ALONE_WAKE_REGEX = /^(?:(?:ei|oi|hey|ok|ola)\s+)?(infinito|infinita|infinitos|infinitas|infinidade)$/i;
// "vai para o episódio vinte e cinco" = 7 palavras após o wake-word.
const MAX_COMMAND_WORDS = 8;
const MAX_PT_WAKE_COMMAND_WORDS = 6;

/**
 * Remove acentuação e pontuação para comparação fonética resiliente.
 * Decimais ("1.5", "1,5") viram dois tokens ("1 5") para o parser de
 * velocidade reconhecer.
 */
export function normalizeVoiceText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // remove acentos
    .replace(/[^a-z0-9\s]/g, ' ')   // remove pontuação
    .replace(/\s+/g, ' ')           // normaliza múltiplos espaços
    .trim();
}

// ---------------------------------------------------------------------------
// Números por extenso (pt-BR): zero..noventa e nove, cem/cento e …, mil.
// ---------------------------------------------------------------------------
const NUMBER_WORDS: Record<string, number> = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
  treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16,
  dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30,
  quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80,
  noventa: 90, cem: 100, cento: 100, duzentos: 200, trezentos: 300,
  quatrocentos: 400, quinhentos: 500, seiscentos: 600, setecentos: 700,
  oitocentos: 800, novecentos: 900, mil: 1000,
};

/** Lê um número (dígitos ou extenso, com "e" composto) a partir de tokens[i]. */
function readNumberAt(tokens: string[], i: number): { value: number; next: number } | null {
  const tok = tokens[i];
  if (tok === undefined) return null;
  if (/^\d+$/.test(tok)) return { value: parseInt(tok, 10), next: i + 1 };
  if (!(tok in NUMBER_WORDS)) return null;
  let value = NUMBER_WORDS[tok];
  let next = i + 1;
  // Compostos: "vinte e cinco", "cento e vinte e tres", "mil e duzentos".
  while (tokens[next] === 'e' && tokens[next + 1] !== undefined && tokens[next + 1] in NUMBER_WORDS) {
    const part = NUMBER_WORDS[tokens[next + 1]];
    // "mil e duzentos": soma; qualquer composto pt-BR válido também soma.
    if (part >= value && value !== 1000) break;
    value += part;
    next += 2;
  }
  return { value, next };
}

/** Primeiro número encontrado nos tokens (dígitos ou extenso). */
function findNumber(tokens: string[]): number | null {
  for (let i = 0; i < tokens.length; i++) {
    const read = readNumberAt(tokens, i);
    if (read) return read.value;
  }
  return null;
}

function getLastPtWakeMatch(normalized: string): { matched: boolean; afterText: string } {
  PT_TRANSLATED_WAKE_REGEX.lastIndex = 0;
  let lastEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = PT_TRANSLATED_WAKE_REGEX.exec(normalized)) !== null) {
    lastEnd = match.index + match[0].length;
  }
  if (lastEnd === -1) return { matched: false, afterText: '' };
  return { matched: true, afterText: normalized.slice(lastEnd).trim() };
}

function isValidPtWakeAfterText(afterText: string): boolean {
  if (!afterText) return false;
  const wordCount = afterText.split(' ').filter(Boolean).length;
  if (wordCount < 1 || wordCount > MAX_PT_WAKE_COMMAND_WORDS) return false;
  const matched = matchVoiceCommandRules(afterText);
  if (!matched) return false;
  // Acima de 4 palavras só comandos parametrizados ("vai pro episódio
  // vinte e cinco", "volta trinta e cinco segundos"): diálogo de filme
  // ("ao infinito e alem vamos continuar correndo") não acorda.
  if (wordCount > 4) {
    return ['GO_TO_EPISODE', 'SEEK_FORWARD', 'SEEK_REWIND', 'SEEK_TO_FRACTION', 'SET_SPEED'].includes(matched.action);
  }
  return true;
}

export function hasWakeWord(text: string): boolean {
  const normalized = normalizeVoiceText(text);
  if (!normalized) return false;
  if (STRICT_WAKE_WORD_REGEX.test(normalized)) return true;
  if (PT_ALONE_WAKE_REGEX.test(normalized)) return true;
  const ptMatch = getLastPtWakeMatch(normalized);
  return ptMatch.matched && isValidPtWakeAfterText(ptMatch.afterText);
}

export function isStandaloneWakeWord(text: string): boolean {
  const normalized = normalizeVoiceText(text);
  if (!normalized) return false;
  return STANDALONE_STRICT_WAKE_REGEX.test(normalized) || PT_ALONE_WAKE_REGEX.test(normalized);
}

/**
 * Quando o wake-word aparece no meio de um segmento contínuo, descarta todo
 * texto anterior ao último wake-word para evitar falsos comandos vindos de
 * diálogos anteriores capturados no mesmo resultado.
 */
export function extractCommandAfterWakeWord(normalizedText: string): string {
  if (!normalizedText) return '';
  let lastMatchEnd = -1;
  STRICT_WAKE_GLOBAL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STRICT_WAKE_GLOBAL_REGEX.exec(normalizedText)) !== null) {
    lastMatchEnd = match.index + match[0].length;
  }
  if (lastMatchEnd !== -1) {
    return normalizedText.slice(lastMatchEnd).trim();
  }
  if (PT_ALONE_WAKE_REGEX.test(normalizedText)) {
    return '';
  }
  const ptMatch = getLastPtWakeMatch(normalizedText);
  if (ptMatch.matched) {
    // Wake PT presente: só o trecho posterior conta. Se não é um comando
    // curto válido, é diálogo ("ao infinito e alem…"), não comando solto.
    return isValidPtWakeAfterText(ptMatch.afterText) ? ptMatch.afterText : '';
  }
  return normalizedText;
}

type VoiceRuleMatch = Omit<ParsedVoiceCommand, 'matchedText' | 'confidence'>;

interface VoiceCommandRule {
  /** Retorna o comando (com parâmetros) ou null se a frase não casa. */
  match: (normalizedTarget: string, tokens: string[]) => VoiceRuleMatch | null;
}

const rule = (
  action: PlayerVoiceAction,
  label: string,
  pattern: RegExp
): VoiceCommandRule => ({
  match: (t) => (pattern.test(t) ? { action, label } : null),
});

function formatSeekLabel(direction: 'forward' | 'rewind', seconds: number): string {
  const verb = direction === 'forward' ? 'Avançar' : 'Voltar';
  if (seconds >= 60 && seconds % 60 === 0) {
    const min = seconds / 60;
    return `${verb} ${min} min`;
  }
  return `${verb} ${seconds}s`;
}

/**
 * Seek livre: verbo de direção + quantidade opcional (dígitos ou extenso)
 * + unidade opcional (segundos/minutos/horas). Sem quantidade, 10s.
 * "meio minuto" = 30s; "um minuto e meio" = 90s.
 */
function matchSeek(direction: 'forward' | 'rewind'): VoiceCommandRule {
  const forwardVerbs =
    /\b(avancar|avanca|adiantar|adianta|pular|pula|pule|passar|passa|mais)\b/;
  const rewindVerbs =
    /\b(voltar|volta|retroceder|retrocede|recuar|recua|menos)\b/;
  return {
    match: (t, tokens) => {
      const hasVerb = (direction === 'forward' ? forwardVerbs : rewindVerbs).test(t);
      const bareAmount =
        direction === 'forward' &&
        /^(10 segundos|dez segundos)$/.test(t);
      if (!hasVerb && !bareAmount) return null;
      // Não rouba comandos vizinhos: abertura/intro e episódio são de outras regras.
      if (/\b(abertura|intro|episodio|ep)\b/.test(t)) return null;
      if (direction === 'forward' && /\b(pra frente|para frente|frente)\b/.test(t) && !/\d/.test(t) && findNumber(tokens) === null) {
        return { action: 'SEEK_FORWARD', label: formatSeekLabel('forward', 10), seekSeconds: 10 };
      }

      let seconds: number | null = null;
      // "meio minuto" sozinho = 30s; "um e meio minuto" = 90s (loop abaixo).
      if (/\bmeio minuto\b/.test(t) && !/\be meio minuto\b/.test(t)) {
        seconds = 30;
      } else if (/\bmeia hora\b/.test(t)) {
        seconds = 1800;
      } else {
        // Procura "<número> <unidade>" ou número solto após o verbo.
        for (let i = 0; i < tokens.length; i++) {
          const read = readNumberAt(tokens, i);
          if (!read) continue;
          // "um pouquinho/pouco/tiquinho": o "um" é artigo, não
          // quantidade — sem isto virava seek de 1s.
          if ((tokens[i] === 'um' || tokens[i] === 'uma') &&
              /^(pouquinho|pouco|tiquinho|tiquinho|bocadinho)$/.test(tokens[read.next] || '')) continue;
          // "um e meio minuto" / "dois e meio minutos": N + 0,5 unidade
          // (antes caía em SET_SPEED 1.5x ou seek de 31s).
          if (tokens[read.next] === 'e' && /^(meio|meia)$/.test(tokens[read.next + 1] || '')) {
            const halfUnit = tokens[read.next + 2] || '';
            if (/^(minuto|minutos|min|mins)$/.test(halfUnit)) { seconds = read.value * 60 + 30; break; }
            if (/^(hora|horas|h)$/.test(halfUnit)) { seconds = read.value * 3600 + 1800; break; }
          }
          const unit = tokens[read.next] || '';
          if (/^(segundo|segundos|seg|segs|s)$/.test(unit)) seconds = read.value;
          else if (/^(minuto|minutos|min|mins)$/.test(unit)) seconds = read.value * 60;
          else if (/^(hora|horas|h)$/.test(unit)) seconds = read.value * 3600;
          else if (seconds === null) seconds = read.value; // "pula 30", "volta trinta"
          if (seconds !== null && unit) break;
        }
        if (seconds !== null && /\be meio\b/.test(t) && /\bminutos?\b/.test(t) && seconds % 60 === 0) seconds += 30;
        // "uma hora e meia" = 5400 (antes 3600: o "e meia" só valia p/
        // minuto); teto de 3600 abaixo continua valendo.
        if (seconds !== null && /\be mei[ao]\b/.test(t) && /\bhoras?\b/.test(t) && seconds % 3600 === 0) seconds += 1800;
        // Composto "um minuto e trinta segundos" soma o segundo termo
        // (antes parava no primeiro: 60 em vez de 90). O segundo termo
        // pode ser composto ele mesmo ("…e vinte e cinco segundos" =
        // 85, não 80): readNumberAt lê o extenso inteiro até a unidade.
        if (seconds !== null) {
          const tail = t.match(/\b(?:horas?|minutos?)\s+e\s+(.+?)\s+(segundos?|minutos?)\b/);
          if (tail && !/^mei[ao]\b/.test(tail[1])) {
            const extra = readNumberAt(tail[1].split(' '), 0)?.value ?? null;
            if (extra !== null && extra > 0) {
              seconds += /^minuto/.test(tail[2]) ? extra * 60 : extra;
            }
          }
        }
      }
      if (seconds === null) {
        // Verbos sem quantidade só valem nas formas clássicas de 10s;
        // "mais"/"menos" soltos são de volume, não de seek.
        if (/\b(mais|menos)\b/.test(t)) return null;
        if (direction === 'rewind' && !/\b(voltar|volta|retroceder|retrocede|recuar|recua)\b/.test(t)) return null;
        if (direction === 'forward' && /\b(pular|pula|pule|passar|passa)\b/.test(t) && !/\b(frente)\b/.test(t)) return null;
        seconds = 10;
      }
      if (seconds === 0) return null; // "volta zero segundos" é no-op, não 1s
      seconds = Math.max(1, Math.min(seconds, 3600));
      return {
        action: direction === 'forward' ? 'SEEK_FORWARD' : 'SEEK_REWIND',
        label: formatSeekLabel(direction, seconds),
        seekSeconds: seconds,
      };
    },
  };
}

const VOICE_COMMAND_RULES: VoiceCommandRule[] = [
  rule(
    'PAUSE',
    'Pausar reprodução',
    /\b(pause|pausar|pausa|pauso|pausado|pare|parar|parar o video|parar video|para o video|para o filme|parar o filme|para tudo|para ai|para agora|da uma pausa|dar uma pausa|faz uma pausa|segura|aguarda|espera)\b/
  ),
  // Avaliado antes de MINI_PLAYER e SEEK_REWIND para "sair do mini player" / "voltar do mini player" restaurarem corretamente
  rule(
    'EXIT_MINI_PLAYER',
    'Sair do mini-player',
    /\b(sair do mini player|sair do miniplayer|sair do pip|fechar mini player|fechar o mini player|fechar miniplayer|restaurar player|voltar do mini player|voltar do miniplayer|tirar do mini player|tirar mini player)\b/
  ),
  // Avaliado antes de PLAY para "mini play" / "mini player" / "mine play" nunca caírem em PLAY
  rule(
    'MINI_PLAYER',
    'Mini-player',
    /\b(mini player|miniplayer|mini play|minha player|mine player|modo mini player|modo miniplayer|abrir mini player|colocar em mini player|coloca em mini player|picture in picture|pip|janela flutuante|player flutuante|player pequeno|mini tela|telinha|tela pequena)\b/
  ),
  // Episódio N antes de NEXT_EPISODE/PLAY/SEEK ("vai pro episódio 5",
  // "coloca o episódio cinco"). Sem número, não casa.
  {
    match: (t, tokens) => {
      if (!/\b(episodio|ep)\b/.test(t)) return null;
      if (/\b(proximo|proxima)\b/.test(t)) return null;
      // "temporada dois episódio três": sem ação de trocar temporada,
      // ir só ao episódio 3 da temporada atual é o conteúdo errado.
      if (/\btemporada\b/.test(t)) return null;
      const epIndex = tokens.findIndex((tok) => tok === 'episodio' || tok === 'ep');
      const after = epIndex >= 0 ? tokens.slice(epIndex + 1) : tokens;
      const episode = findNumber(after);
      if (episode === null || episode < 1 || episode > 999) return null;
      return { action: 'GO_TO_EPISODE', label: `Episódio ${episode}`, episode };
    },
  },
  rule(
    'NEXT_EPISODE',
    'Próximo episódio',
    /\b(proximo episodio|proximo ep|avancar episodio|passar episodio|proxima temporada|proximo capitulo|proxima parte)\b|^proxim[oa]$|^proxim[oa] (por favor|ai|agora)$/
  ),
  // Áudio dublado/legendado antes de legenda on/off e de PLAY ("coloca
  // dublado" troca de servidor; "quero legendado" idem + legenda ligada).
  rule(
    'AUDIO_DUBBED',
    'Áudio dublado',
    /\b(audio dublado|dublado|dublada|dublagem|audio em portugues|em portugues|audio portugues)\b/
  ),
  rule(
    'AUDIO_SUBTITLED',
    'Áudio legendado',
    /\b(audio legendado|legendado|legendada|audio original|original com legenda|audio em ingles|em ingles)\b/
  ),
  // Legenda on/off (antes de VOLUME/SEEK: "tira a legenda" não é seek).
  rule(
    'SUBTITLES_OFF',
    'Desligar legenda',
    /\b(desliga|desligar|tira|tirar|remove|remover|esconde|esconder|sem|desativa|desativar)\b[^]*\blegendas?\b|\blegendas? (off|desligada|desligadas)\b/
  ),
  rule(
    'SUBTITLES_ON',
    'Ligar legenda',
    /\b(liga|ligar|ativa|ativar|coloca|colocar|mostra|mostrar|poe|por|quero|com)\b[^]*\blegendas?\b|\blegendas? (on|ligada|ligadas)\b|^legendas?$/
  ),
  // Velocidade: 0.5 / 1 / 1.5 / 2x ("velocidade dois", "1 e meio",
  // "meia velocidade", "velocidade normal", "dobro", "duas vezes").
  {
    match: (t, tokens) => {
      // "volta um e meio minuto" é seek, não velocidade 1.5x.
      if (/\b(segundos?|minutos?|horas?)\b/.test(t) && !/\b(velocidade|velocidad|rapidez)\b/.test(t)) return null;
      const mentionsSpeed = /\b(velocidade|velocidad|rapidez)\b/.test(t);
      let rate: number | null = null;
      if (/\b(meia velocidade|metade da velocidade)\b/.test(t)) rate = 0.5;
      else if (/\b(velocidade normal|normal)\b/.test(t) && mentionsSpeed) rate = 1;
      else if (/\b(dobro|duas vezes|2 vezes|2x|dois x|dois vezes)\b/.test(t)) rate = 2;
      else if (/\b(um e meio|uma e meia|1 e meio|1 5x?|um virgula cinco|1 ponto 5)\b/.test(t)) rate = 1.5;
      else if (/\b(zero e meio|0 e meio|0 5x?|zero virgula cinco|meio x)\b/.test(t)) rate = 0.5;
      else if (mentionsSpeed || /\b(vezes|x)\b/.test(t)) {
        const n = findNumber(tokens);
        if (n === 1 || n === 2) rate = n;
        else if (n === 15) rate = 1.5;
        else if (n === 5 && /\b0\b/.test(t)) rate = 0.5;
      }
      if (rate === null) return null;
      // "normal"/número solto sem contexto de velocidade não casa.
      if (!mentionsSpeed && !/(vezes|x|dobro|meia velocidade)/.test(t) && !/\b(um e meio|uma e meia|1 5x?|0 5x?)\b/.test(t)) return null;
      const label = `Velocidade ${String(rate).replace('.', ',')}x`;
      return { action: 'SET_SPEED', label, playbackRate: rate };
    },
  },
  // "vai pra metade" / "pula pro meio" / "volta pro começo": fração da duração.
  {
    match: (t) => {
      // "meio minuto" / "um minuto e meio" é seek relativo, não fração.
      if (/\bminutos?\b/.test(t)) return null;
      if (/\b(metade|meio)\b/.test(t) && /\b(vai|ir|pula|pular|avanca|avancar|volta|voltar|coloca|colocar|pra|para|pro)\b/.test(t)) {
        return { action: 'SEEK_TO_FRACTION', label: 'Ir para a metade', seekFraction: 0.5 };
      }
      if (/\b(comeco|inicio)\b/.test(t) && /\b(vai|ir|volta|voltar|coloca|colocar|pra|para|pro)\b/.test(t) && !/\b(episodio|abertura)\b/.test(t)) {
        return { action: 'SEEK_TO_FRACTION', label: 'Voltar ao começo', seekFraction: 0 };
      }
      return null;
    },
  },
  // Seek livre antes de SKIP_INTRO ("pula 30 segundos" avança 30s).
  matchSeek('forward'),
  rule(
    'SKIP_INTRO',
    'Pular abertura',
    /\b(pular abertura|pula abertura|pular a abertura|pula a abertura|tira a abertura|tirar abertura|tirar a abertura|passa a abertura|passar abertura|pula essa parte|pular intro|pula intro|skip intro|pular|pula|pule|abertura)\b/
  ),
  // Avaliado antes de FULLSCREEN, VOLUME_DOWN, SEEK_REWIND e CLOSE_PLAYER
  // para "sair da tela cheia", "fechar tela cheia" etc. não fecharem o player.
  rule(
    'EXIT_FULLSCREEN',
    'Sair da tela cheia',
    /\b(sair da tela cheia|sair de tela cheia|sair do fullscreen|sair da tela inteira|fechar tela cheia|tirar tela cheia|tirar da tela cheia|desativar tela cheia|minimizar|tela normal|modo normal|modo cartao|voltar ao normal|voltar para o cartao|voltar pro cartao|volta pro cartao|volta ao normal|diminuir tela|diminuir a tela|reduzir tela|reduzir a tela|encolher|sair do modo cinema)\b/
  ),
  // Avaliado antes de VOLUME_UP para "aumentar tela" ir para tela cheia
  rule(
    'FULLSCREEN',
    'Tela cheia',
    /\b(tela cheia|tela cheio|telas cheias|maximizar|fullscreen|expandir tela|expandir a tela|expandir player|expandir o player|tela inteira|tela grande|modo tela cheia|modo cinema|ir para tela cheia|ir pra tela cheia|ir para a tela cheia|ir pra a tela cheia|entrar em tela cheia|entrar na tela cheia|colocar em tela cheia|coloca em tela cheia|abrir tela cheia|abrir em tela cheia|aumentar tela|aumentar a tela|aumenta tela|aumenta a tela|ampliar tela|ampliar a tela|expandir)\b/
  ),
  // Fechar o player (depois de EXIT_FULLSCREEN/EXIT_MINI_PLAYER).
  rule(
    'CLOSE_PLAYER',
    'Fechar player',
    /\b(fecha|fechar|encerra|encerrar|sair|fecha isso|fechar isso)\b[^]*\b(player|filme|video|serie|episodio)\b|\b(fechar o player|fecha o player|sair do filme|sair do player|fechar tudo|fecha tudo|encerrar reproducao)\b|^fechar$|^fecha$/
  ),
  rule(
    'PLAY',
    'Continuar reprodução',
    /\b(play|reproduzir|reproduz|reproduza|reproduzindo|continuar|continua|continue|continuando|pode continuar|despausar|despausa|roda|rodar|dar play|da play|de play|voltar a passar|volta o filme|volta o video|voltar o video|tocar|toca|solta o play|solta o filme|solta o video|solta|iniciar|inicia|comecar|comeca|assistir|volta ai)\b/
  ),
  rule(
    'VOLUME_UP',
    'Volume +10%',
    /\b(aumentar volume|aumenta o volume|aumenta volume|aumentando|aumentar o som|aumenta o som|aumentar som|aumenta som|subir volume|sobe o volume|subir som|sobe o som|mais alto|mais volume|volume mais|mais som|som mais alto|volume alto|ta baixo|muito baixo|ta muito baixo|sobe|subir|aumentar|aumenta)\b/
  ),
  rule(
    'VOLUME_DOWN',
    'Volume -10%',
    /\b(diminuir volume|diminui o volume|diminui volume|diminuindo|diminuir o som|diminui o som|diminuir som|diminui som|abaixar volume|abaixa o volume|abaixa volume|abaixando|abaixar o som|abaixa o som|abaixar som|abaixa som|baixar volume|baixa o volume|baixar som|baixa o som|menos som|som mais baixo|mais baixo|menos volume|volume baixo|ta alto|muito alto|ta muito alto|diminuir|diminui|abaixar|abaixa|baixa)\b/
  ),
  // Mudo DIRECIONAL: desmutar nunca muta e vice-versa. UNMUTE primeiro
  // ("tira do mudo" contém "mudo", mas é o oposto de mutar).
  rule(
    'UNMUTE',
    'Tirar do mudo',
    /\b(desmuta|desmutar|desmutado|tira do mudo|tirar do mudo|tirar o mudo|tira o mudo|sair do mudo|ativar som|ativa o som|ativar o som|colocar som|coloca o som|voltar o som|volta o som|ligar o som|liga o som|com som)\b/
  ),
  rule(
    'MUTE',
    'Silenciar / Mudo',
    /\b(mudo|mutar|muta|silencia|silenciar|silencio|sem som|tirar o som|tira o som|desativar som|desativa o som|cortar o som|corta o som|desligar o som|desliga o som)\b/
  ),
  // Seek de volta por último entre os verbos "volta*" (PLAY/UNMUTE já
  // capturaram "volta o filme"/"volta o som").
  matchSeek('rewind'),
  rule(
    'ASPECT_RATIO',
    'Ajustar proporção da tela',
    /\b(ajustar tela|ajustar|ajusta tela|esticar|ajuste|proporcao|formato)\b/
  ),
];

/** Negação explícita (não/nunca/nem/jamais) no comando normalizado. */
export function hasVoiceNegation(normalizedTarget: string): boolean {
  const t = normalizedTarget || '';
  if (/\b(nao|nunca|nem|jamais)\b/.test(t)) return true;
  // "sem pausar/fechar/trocar…" e "para/deixa de pausar…" também são
  // negação do verbo — antes "sem pausar" executava PAUSE (o oposto).
  // "sem legenda"/"sem som" são substantivo, continuam comandos.
  return /\b(sem|para de|deixa de|deixar de)\s+(pausar|fechar|pular|avancar|voltar|trocar|mutar|silenciar|aumentar|diminuir|ligar|desligar|tirar|colocar|reproduzir|continuar|sair|entrar|abrir|mexer|passar|adiantar|retroceder|parar)\b/.test(t);
}

function matchVoiceCommandRules(normalizedTarget: string): VoiceRuleMatch | null {
  const tokens = normalizedTarget.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > MAX_COMMAND_WORDS) {
    return null;
  }
  // "para" isolado é PAUSE (a regra de PAUSE usa \bpara\b via alternativas
  // compostas; o token solto é tratado aqui para não casar "para frente").
  if (normalizedTarget === 'para') return { action: 'PAUSE', label: 'Pausar reprodução' };
  // Negação em qualquer posição inverte o pedido ("não pausa", "não
  // aumenta o volume", "não quero legenda" — que antes LIGAVA a
  // legenda —, "não vai pro próximo episódio", "pausa não"): executar
  // o oposto é o pior erro. A lista antiga de verbos deixava passar
  // aumenta/diminui/silencia/continua/quero/vai/passa/entrar.
  // "sem legenda"/"sem som" NÃO são negação aqui: são comandos.
  if (hasVoiceNegation(normalizedTarget)) return null;
  // Seek de zero é no-op ("pula 0" não vira pular abertura).
  if (/\b(pula|pular|avanca|avancar|volta|voltar|passa|passar|adianta|retrocede)\b[^]*\b(zero|0)\b/.test(normalizedTarget)) return null;
  // "para de pausar/fechar/...": parar DE fazer, não executar.
  if (/\bpara de\s+(pausar|fechar|pular|avancar|voltar|trocar|mexer)\b/.test(normalizedTarget)) return null;
  for (const voiceRule of VOICE_COMMAND_RULES) {
    const matched = voiceRule.match(normalizedTarget, tokens);
    if (matched) return matched;
  }
  return null;
}

/**
 * Analisa a frase dita e extrai a ação do player correspondente.
 * Se o wake-word "infinity" estiver presente, avalia apenas o trecho posterior a ele.
 */
export function parseVoiceCommand(rawText: string): ParsedVoiceCommand | null {
  const normalized = normalizeVoiceText(rawText);
  if (!normalized) return null;

  const target = extractCommandAfterWakeWord(normalized);
  if (!target) return null;

  const matched = matchVoiceCommandRules(target);
  return matched ? { ...matched, matchedText: rawText } : null;
}

export interface VoiceAlternative {
  transcript: string;
  confidence?: number;
}

export interface BestVoiceAlternativeResult {
  wakeDetected: boolean;
  bestTranscript: string;
  command: ParsedVoiceCommand | null;
  /** Comando reconhecido mas rejeitado pelo limiar de confiança da ação. */
  lowConfidenceCommand: ParsedVoiceCommand | null;
}

/**
 * Avalia todas as hipóteses retornadas pelo SpeechRecognition (maxAlternatives)
 * para capturar a wake-word e comandos mesmo em voz grave, aguda, baixa ou distante.
 * Aceita strings (motor WebAudio/STT) ou {transcript, confidence} (Web Speech):
 * hipóteses com confiança conhecida abaixo do limiar da ação são rejeitadas
 * em favor de outra hipótese que passe; se nenhuma passa, o comando volta
 * em `lowConfidenceCommand` para o feedback "não entendi bem".
 */
export function parseBestVoiceAlternative(
  alternatives: Array<string | VoiceAlternative>
): BestVoiceAlternativeResult {
  let wakeDetected = false;
  let wakeTranscript = '';
  let fallbackCommand: ParsedVoiceCommand | null = null;
  let fallbackTranscript = '';
  let lowConfidenceCommand: ParsedVoiceCommand | null = null;
  let lowConfidenceTranscript = '';

  const normalizedAlternatives: VoiceAlternative[] = (alternatives || []).map((alt) =>
    typeof alt === 'string' ? { transcript: alt } : alt
  );
  const primaryNormalized = normalizeVoiceText(normalizedAlternatives[0]?.transcript || '');
  const primaryWordCount = primaryNormalized ? primaryNormalized.split(' ').filter(Boolean).length : 0;

  // Negação na hipótese primária veta TODAS: o STT às vezes derruba o
  // "não" numa hipótese secundária ("não pausa" / "pausa") e executar
  // a secundária é exatamente o oposto do que foi dito.
  const primaryTarget = extractCommandAfterWakeWord(primaryNormalized);
  if (primaryTarget && hasVoiceNegation(primaryTarget)) {
    return {
      wakeDetected: hasWakeWord(normalizedAlternatives[0]?.transcript || ''),
      bestTranscript: (normalizedAlternatives[0]?.transcript || '').trim(),
      command: null,
      lowConfidenceCommand: null,
    };
  }

  for (let i = 0; i < normalizedAlternatives.length; i++) {
    const { transcript: raw, confidence } = normalizedAlternatives[i];
    const trimmed = (raw || '').trim();
    if (!trimmed) continue;
    const isPrimary = i === 0;

    const hasWake = hasWakeWord(trimmed);
    const parsed = parseVoiceCommand(trimmed);
    const cmd: ParsedVoiceCommand | null = parsed
      ? { ...parsed, confidence: typeof confidence === 'number' ? confidence : undefined }
      : null;
    const passesConfidence = cmd ? meetsConfidenceThreshold(cmd.action, confidence) : false;

    // Na hipótese primária (i === 0), hasWake acorda sozinho ou com comando.
    // Em hipóteses secundárias (i > 0), acorda se houver comando OU se a fala capturada
    // for curta (1-2 palavras, ex: usuário disse apenas "Infinity" e o STT PT-BR colocou
    // "enfim"/"finito" na 1ª alternativa e "infinity" na 2ª).
    const isShortStandaloneWakeAlt =
      !isPrimary && primaryWordCount >= 1 && primaryWordCount <= 2 && isStandaloneWakeWord(trimmed);

    if (hasWake && (isPrimary || cmd !== null || isShortStandaloneWakeAlt)) {
      wakeDetected = true;
      if (!wakeTranscript) wakeTranscript = trimmed;
    }

    if (cmd && !passesConfidence) {
      if (!lowConfidenceCommand) {
        lowConfidenceCommand = cmd;
        lowConfidenceTranscript = trimmed;
      }
      continue;
    }

    if (cmd) {
      if (hasWake) {
        return { wakeDetected: true, bestTranscript: trimmed, command: cmd, lowConfidenceCommand: null };
      }
      if (!fallbackCommand) {
        fallbackCommand = cmd;
        fallbackTranscript = trimmed;
      }
    }
  }

  if (fallbackCommand) {
    return { wakeDetected, bestTranscript: fallbackTranscript, command: fallbackCommand, lowConfidenceCommand: null };
  }

  return {
    wakeDetected,
    bestTranscript: wakeTranscript || lowConfidenceTranscript || (normalizedAlternatives[0]?.transcript || '').trim(),
    command: null,
    lowConfidenceCommand,
  };
}

// ---------------------------------------------------------------------------
// Telemetria local de sucesso/falha por comando — NUNCA guarda transcrição.
// Contadores agregados em storage (localStorage no hook), no padrão das
// demais preferências locais do player.
// ---------------------------------------------------------------------------
export const VOICE_TELEMETRY_STORAGE_KEY = 'playinfinity_voice_telemetry_v1';

export interface VoiceTelemetryEntry {
  success: number;
  failure: number;
}
export type VoiceTelemetry = Record<string, VoiceTelemetryEntry>;

export function recordVoiceTelemetry(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  action: PlayerVoiceAction | 'UNMATCHED',
  outcome: 'success' | 'failure'
): VoiceTelemetry | null {
  if (!storage) return null;
  try {
    let telemetry: VoiceTelemetry = {};
    const raw = storage.getItem(VOICE_TELEMETRY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') telemetry = parsed;
    }
    const entry = telemetry[action] || { success: 0, failure: 0 };
    entry[outcome] = (Number(entry[outcome]) || 0) + 1;
    telemetry[action] = entry;
    storage.setItem(VOICE_TELEMETRY_STORAGE_KEY, JSON.stringify(telemetry));
    return telemetry;
  } catch {
    return null;
  }
}

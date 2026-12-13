/**
 * Comandos de voz do player de TV AO VIVO (LivePlayerModal).
 *
 * Arquivo próprio de propósito: o parser principal (voiceCommandParser.ts,
 * comandos do player VOD) é de outra frente e não deve ser alterado aqui.
 * Reaproveita dele só a normalização e a extração pós wake-word "Infinity".
 *
 * NOTA DE INTEGRAÇÃO: se um dia os comandos live entrarem no parser
 * principal, as ações abaixo mapeiam 1:1 para um union próprio — basta
 * mover `parseLiveVoiceCommand`/`matchLiveChannelByName` para lá.
 */
import { normalizeVoiceText, extractCommandAfterWakeWord, hasVoiceNegation } from './voiceCommandParser';

export type LiveVoiceAction =
  | 'NEXT_CHANNEL'
  | 'PREV_CHANNEL'
  | 'CHANNEL_BY_NAME'
  | 'BACK'
  | 'CLOSE'
  | 'MUTE_ON'
  | 'MUTE_OFF'
  | 'FULLSCREEN'
  | 'EXIT_FULLSCREEN'
  | 'VOLUME_UP'
  | 'VOLUME_DOWN'
  | 'PLAY'
  | 'PAUSE';

export interface LiveVoiceChannelRef {
  id: string;
  name: string;
}

export interface ParsedLiveVoiceCommand {
  action: LiveVoiceAction;
  label: string;
  matchedText: string;
  channelId?: string;
  channelName?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Match tolerante de canal por nome
// ─────────────────────────────────────────────────────────────────────────────

/** Tokens de qualidade/formato que não distinguem canal ("Globo HD" = "Globo"). */
const QUALITY_TOKENS = new Set(['hd', 'fhd', 'full', 'uhd', '4k', 'sd', '1080p', '720p', 'ao', 'vivo', 'tv']);

/**
 * Apelidos fonéticos: como o STT pt-BR costuma transcrever nomes de canais
 * gringos/siglas. Aplicado na frase falada (antes do match), não no catálogo.
 */
const SPOKEN_ALIASES: Array<[RegExp, string]> = [
  [/\besporte tv\b/g, 'sportv'],
  [/\bsport tv\b/g, 'sportv'],
  [/\besportv\b/g, 'sportv'],
  [/\bpremier\b/g, 'premiere'],
  [/\bpremieres\b/g, 'premiere'],
  [/\besse be te\b/g, 'sbt'],
  [/\bes be te\b/g, 'sbt'],
  [/\be esse pe ene\b/g, 'espn'],
  [/\bdiscoveri\b/g, 'discovery'],
  [/\bcartum\b/g, 'cartoon'],
  [/\bcartoon network\b/g, 'cartoon'],
  [/\bnick\b/g, 'nickelodeon'],
  [/\btele cine\b/g, 'telecine'],
  [/\bh b o\b/g, 'hbo'],
  [/\bc n n\b/g, 'cnn'],
  [/\bglobo news\b/g, 'globonews'],
  [/\brecord news\b/g, 'recordnews'],
  [/\bband news\b/g, 'bandnews'],
  [/\bjovem pan\b/g, 'jovempan']
];

const CHANNEL_NUMBER_WORDS: Record<string, string> = {
  um: '1', uma: '1', dois: '2', duas: '2', tres: '3', quatro: '4',
  cinco: '5', seis: '6', sete: '7', oito: '8', nove: '9', dez: '10',
};

/** "premiere dois" = "Premiere 2": número falado vira dígito dos dois lados. */
function spokenNumbersToDigits(text: string): string {
  return text.split(' ').map((t) => CHANNEL_NUMBER_WORDS[t] || t).join(' ');
}

export function normalizeChannelQuery(text: string): string {
  let normalized = spokenNumbersToDigits(normalizeVoiceText(text));
  for (const [pattern, replacement] of SPOKEN_ALIASES) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

function channelTokens(name: string): string[] {
  return spokenNumbersToDigits(normalizeVoiceText(name))
    .split(' ')
    .filter((t) => t && !QUALITY_TOKENS.has(t));
}

function queryTokens(query: string): string[] {
  return normalizeChannelQuery(query)
    .split(' ')
    .filter((t) => t && !QUALITY_TOKENS.has(t));
}

/** Distância de edição limitada (só interessa saber se é <= 2). */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

function tokenMatches(queryToken: string, nameToken: string): boolean {
  if (queryToken === nameToken) return true;
  // Prefixo: "premier"→"premiere", "glob"→"globo" (mín. 4 letras p/ não casar lixo)
  if (queryToken.length >= 4 && nameToken.startsWith(queryToken)) return true;
  if (nameToken.length >= 4 && queryToken.startsWith(nameToken)) return true;
  // Erro de transcrição de 1-2 letras em tokens longos: "sporti"→"sportv" não,
  // "premiere"→"premierre" sim.
  if (queryToken.length >= 5 && editDistance(queryToken, nameToken) <= (queryToken.length >= 8 ? 2 : 1)) return true;
  return false;
}

export interface LiveChannelMatch {
  channel: LiveVoiceChannelRef;
  score: number;
}

/**
 * Encontra o canal mais provável para o nome falado. Retorna null quando
 * nada casa com confiança (melhor não trocar de canal do que trocar errado).
 * Score: 100 exato, ~90 todos os tokens falados presentes, parcial só se
 * for token único forte. Empate no topo com scores iguais → null (ambíguo,
 * ex.: "Premiere" com Premiere 1..7 na lista devolve o de menor número?
 * Não: devolve o primeiro da lista, que é a ordem do catálogo — o canal
 * "principal" costuma vir antes das variantes numeradas).
 */
export function matchLiveChannelByName(
  query: string,
  channels: LiveVoiceChannelRef[]
): LiveChannelMatch | null {
  const qTokens = queryTokens(query);
  if (qTokens.length === 0 || !channels || channels.length === 0) return null;
  const qJoined = qTokens.join(' ');
  // Número solto ("canal 5") não é nome de canal: sem isto casava o
  // primeiro canal da lista com token "5" (SporTV 5, Premiere 5…) e
  // trocava para um canal arbitrário. Só casa nome exatamente numérico.
  const numericOnly = qTokens.every((t) => /^\d+$/.test(t));

  let best: LiveChannelMatch | null = null;
  for (const channel of channels) {
    const nTokens = channelTokens(channel.name);
    if (nTokens.length === 0) continue;
    const nJoined = nTokens.join(' ');

    let score = 0;
    if (nJoined === qJoined) {
      score = 100;
    } else if (numericOnly) {
      score = 0;
    } else if (qTokens.every((qt) => nTokens.some((nt) => tokenMatches(qt, nt)))) {
      // Todos os tokens falados estão no nome. Penaliza nome muito maior
      // ("globo" prefere "Globo" a "Globo News"/"Globo Internacional").
      score = 90 - Math.min(20, (nTokens.length - qTokens.length) * 6);
      // Número falado ("premiere 2") precisa bater com o número do canal.
      const qNumbers = qTokens.filter((t) => /^\d+$/.test(t));
      if (qNumbers.length > 0 && !qNumbers.every((n) => nTokens.includes(n))) score = 0;
    } else if (qTokens.length === 1 && nTokens.length === 1 && tokenMatches(qTokens[0], nTokens[0])) {
      score = 80;
    }

    if (score >= 70 && (!best || score > best.score)) {
      best = { channel, score };
      if (score === 100) break;
    }
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parser de comandos
// ─────────────────────────────────────────────────────────────────────────────

interface LiveRule {
  action: Exclude<LiveVoiceAction, 'CHANNEL_BY_NAME'>;
  label: string;
  pattern: RegExp;
}

// Ordem importa: frases mais específicas primeiro ("sair da tela cheia"
// antes de "sair"/fechar; "tirar do mudo" antes de "mudo").
const LIVE_RULES: LiveRule[] = [
  {
    action: 'EXIT_FULLSCREEN',
    label: 'Sair da tela cheia',
    pattern: /\b(sair da tela cheia|sair de tela cheia|sair do fullscreen|fechar tela cheia|tirar tela cheia|tirar da tela cheia|tela normal|minimizar|diminuir tela|diminuir a tela|reduzir tela)\b/
  },
  {
    action: 'CLOSE',
    label: 'Fechar player',
    pattern: /\b(fechar|fecha|fechar o player|fechar player|sair do player|sair da tv|encerrar|desligar a tv|desligar tv)\b/
  },
  {
    action: 'NEXT_CHANNEL',
    label: 'Próximo canal',
    pattern: /\b(proximo canal|proxima canal|canal seguinte|avancar canal|passar canal|passa o canal|trocar de canal|mudar de canal|proximo|proxima|seguinte)\b/
  },
  {
    action: 'PREV_CHANNEL',
    label: 'Canal anterior',
    pattern: /\b(canal anterior|canal de tras|voltar canal|volta o canal|voltar o canal|anterior)\b/
  },
  {
    // Mudo DIRECIONAL: desligar o mudo é comando próprio, não toggle.
    action: 'MUTE_OFF',
    label: 'Ativar som',
    pattern: /\b(tirar do mudo|tira do mudo|tirar o mudo|tira o mudo|tirar esse mudo|tira esse mudo|remover o mudo|remove o mudo|sair do mudo|sai do mudo|desmutar|desmuta|ativar som|ativa o som|ativar o som|colocar som|coloca o som|voltar o som|volta o som|ligar o som|liga o som|com som|som ligado)\b/
  },
  {
    action: 'MUTE_ON',
    label: 'Silenciar',
    pattern: /\b(mudo|mutar|silenciar|silencio|sem som|tirar o som|tira o som|desativar som|desativar o som|cortar o som|desligar o som|desliga o som)\b/
  },
  {
    action: 'FULLSCREEN',
    label: 'Tela cheia',
    pattern: /\b(tela cheia|tela inteira|maximizar|fullscreen|expandir tela|expandir a tela|aumentar tela|aumentar a tela|modo cinema)\b/
  },
  {
    action: 'VOLUME_UP',
    label: 'Volume +',
    pattern: /\b(aumentar volume|aumenta o volume|aumenta volume|aumentar o som|aumenta o som|subir volume|sobe o volume|mais alto|mais volume)\b/
  },
  {
    action: 'VOLUME_DOWN',
    label: 'Volume −',
    pattern: /\b(diminuir volume|diminui o volume|diminui volume|diminuir o som|diminui o som|abaixar volume|abaixa o volume|baixar volume|baixa o volume|mais baixo|menos volume)\b/
  },
  {
    action: 'PAUSE',
    label: 'Pausar',
    pattern: /\b(pause|pausar|pausa|parar|para o canal|congelar)\b/
  },
  {
    action: 'PLAY',
    label: 'Continuar',
    pattern: /\b(play|continuar|continua|despausar|voltar a tocar|tocar|reproduzir)\b/
  },
  {
    // "voltar" sozinho = voltar (sair da tela cheia ou fechar, decidido no
    // modal). Depois de PREV/MUTE_OFF/PLAY p/ não roubar "voltar o canal/som".
    action: 'BACK',
    label: 'Voltar',
    pattern: /^(voltar|volta|sair|sai)$/
  }
];

/** Prefixos que introduzem nome de canal: "canal Globo", "coloca na Record". */
const CHANNEL_PREFIX_REGEX =
  /^(?:canal|coloca|colocar|bota|botar|muda|mudar|troca|trocar|quero|assistir|ver|abre|abrir)(?:\s+(?:para|pra|pro|no|na|nos|nas|o|a|os|as|canal))*\s+(.+)$/;

export function parseLiveVoiceCommand(
  rawText: string,
  channels: LiveVoiceChannelRef[] = []
): ParsedLiveVoiceCommand | null {
  const normalized = normalizeVoiceText(rawText);
  if (!normalized) return null;
  const target = extractCommandAfterWakeWord(normalized);
  if (!target) return null;
  // Negação nunca executa ("não fecha", "não troca de canal", "não
  // coloca na Globo"): antes o parser live não tinha guarda nenhuma.
  if (hasVoiceNegation(target)) return null;

  for (const rule of LIVE_RULES) {
    if (rule.pattern.test(target)) {
      return { action: rule.action, label: rule.label, matchedText: rawText };
    }
  }

  // Canal por nome com prefixo explícito ("coloca no SporTV 2")
  const prefixMatch = target.match(CHANNEL_PREFIX_REGEX);
  const nameQuery = prefixMatch ? prefixMatch[1] : target;
  // Nome "pelado" ("Globo", "Premiere 2"): só aceita frase curta p/ não
  // transformar conversa/diálogo do canal em troca de canal.
  if (prefixMatch || target.split(' ').length <= 4) {
    const match = matchLiveChannelByName(nameQuery, channels);
    if (match) {
      return {
        action: 'CHANNEL_BY_NAME',
        label: `Canal ${match.channel.name}`,
        matchedText: rawText,
        channelId: match.channel.id,
        channelName: match.channel.name
      };
    }
  }
  return null;
}

/**
 * Avalia as hipóteses do STT: comando explícito em qualquer hipótese
 * vence; canal por NOME só é aceito da hipótese primária (a de maior
 * confiança do STT). Hipótese secundária fantasiosa que por acaso casa
 * um nome de canal NUNCA troca o canal — sem score de confiança por
 * hipótese, a primária é a única evidência confiável de nome.
 */
export function parseBestLiveVoiceAlternative(
  alternatives: string[],
  channels: LiveVoiceChannelRef[] = []
): ParsedLiveVoiceCommand | null {
  // Negação na primária veta as demais ("não troca de canal" com
  // secundária "troca de canal" sem o "não" executava o oposto).
  const primaryTarget = extractCommandAfterWakeWord(
    normalizeVoiceText((alternatives || [])[0] || ''),
  );
  if (primaryTarget && hasVoiceNegation(primaryTarget)) return null;
  for (let i = 0; i < (alternatives || []).length; i++) {
    const parsed = parseLiveVoiceCommand(alternatives[i] || '', channels);
    if (!parsed) continue;
    if (parsed.action !== 'CHANNEL_BY_NAME') return parsed;
    if (i === 0) return parsed;
    // Nome só em hipótese secundária: ignora e segue procurando um
    // comando explícito nas demais; sem ele, não entendi (null).
  }
  return null;
}

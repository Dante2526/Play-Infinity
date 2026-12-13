export interface LiveChannel {
  id: string;
  name: string;
  category: 'Esportes' | 'TV Aberta' | 'Notícias' | 'Filmes & Séries' | 'Infantil' | 'Variedades';
  logo: string;
  currentProgram?: string;
  quality: '720p' | '1080p' | 'HD';
  isCustom?: boolean;
  /** Veio do catálogo oficial (carimbado na montagem da lista, nunca
   *  do storage custom): canal oficial editado continua oficial. */
  isOfficial?: boolean;
  /** Servidores do catálogo antes de merges custom/admin (perfil
   *  criança só toca nestes). */
  officialServers?: LiveChannel['servers'];
  servers: {
    name: string;
    url: string;
    isProxy?: boolean;
    isEmbed?: boolean;
    referer?: string;
    userAgent?: string;
  }[];
  description?: string;
  /** Nome do canal que realmente toca quando este item é um substituto. */
  substituteLabel?: string;
  /**
   * Quando true, getPublicLiveChannels NAO anexa fontes embed do MinhaTela
   * nem reordena servidores — o canal fica travado nos servers definidos
   * abaixo (usado para canais cuja fonte foi curada manualmente, ex. o
   * Premiere Clubes com o servidor embedTV HLS assinado).
   */
  lockServers?: boolean;
}

export const INITIAL_LIVE_CHANNELS: LiveChannel[] = [
  // --- ESPORTES & PREMIERE ---
  {
    id: 'premiere-1',
    name: 'Premiere Clubes',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Campeonato Brasileiro - Série A & B Ao Vivo',
    quality: '720p',
    description: 'Transmissões completas e exclusivas dos jogos do futebol nacional.',
    // Fonte única curada: embedTV (mesmo operador do embedcanaisdetv.xyz),
    // playlist HLS live disfarçada de error.txt no host s25-cloudfront-net.lat
    // (Cloudflare WAF, CORS * na playlist; segmentos em lb02 sem CORS → proxy).
    // Proxy assinado injeta Referer https://w7.embedtv.cc/ + UA Chrome/126
    // (exigidos pelo WAF para IPs não-datacenter; a VPS passa até sem eles,
    // mas mantemos por fidelidade ao catálogo saimo). Sig = HMAC-SHA256 do
    // PROXY_SECRET sobre a URL upstream — determinístico, não expira; se o
    // PROXY_SECRET for rotacionado, regerar com scripts/vps_sign_premiere_fonte2.py.
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1 (DASH HD)',
        url: '/api/bolodechocolate?canal=Premiere%20Clubes',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Premiere%20Clubes',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-2',
    name: 'Premiere 2 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Transmissão Ao Vivo - Rodada Esportiva',
    quality: '720p',
    description: 'Canal secundário Premiere para rodadas simultâneas de jogos.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Premiere%202',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-3',
    name: 'Premiere 3 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Futebol Ao Vivo - Jogos Simultâneos',
    quality: '720p',
    description: 'Cobertura de todos os lances e partidas dos campeonatos estaduais e nacionais.',
    servers: [
      {
        name: 'Servidor 1 (DASH HD)',
        url: '/api/bolodechocolate?canal=Premiere%203',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Premiere%203',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-4',
    name: 'Premiere 4 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Copa do Brasil & Campeonatos Estaduais',
    quality: '720p',
    description: 'Canal complementar Premiere com cobertura de futebol 100% brasileira.',
    servers: [
      {
        name: 'Servidor 1 (DASH HD)',
        url: '/api/bolodechocolate?canal=Premiere%204',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Premiere%204',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-5',
    name: 'Premiere 5 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Futebol Ao Vivo - Jogos Simultâneos',
    quality: '720p',
    description: 'Canal Premiere 5 com cobertura de jogos ao vivo do futebol nacional.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Premiere%205',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-6',
    name: 'Premiere 6 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Futebol Ao Vivo - Jogos Simultâneos',
    quality: '720p',
    description: 'Canal Premiere 6 com cobertura de jogos ao vivo do futebol nacional.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Premiere%206',
        isProxy: false
      }
    ]
  },
  {
    id: 'premiere-7',
    name: 'Premiere 7 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/premiere-br.png',
    currentProgram: 'Futebol Ao Vivo - Jogos Simultâneos',
    quality: '720p',
    description: 'Canal Premiere 7 com cobertura de jogos ao vivo do futebol nacional.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Premiere%207',
        isProxy: false
      }
    ]
  },
  {
    id: 'sportv',
    name: 'SporTV HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/sportv-br.png',
    currentProgram: 'Tá na Área / Troca de Passes & Jogos Ao Vivo',
    quality: '720p',
    description: 'O canal campeão com debates, cobertura ao vivo, vôlei, basquete e futebol.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=sportv&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=sportv&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/external-channel?name=SporTV',
        isProxy: false
      }
    ]
  },
  {
    id: 'sportv-2',
    name: 'SporTV 2 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/sportv2-br.png',
    currentProgram: 'Eventos Olímpicos, Atletismo e Futebol Ao Vivo',
    quality: '720p',
    description: 'Transmissões esportivas variadas e grandes competições mundiais.',
    servers: [
      {
        name: 'Servidor 1 (DASH HD)',
        url: '/api/bolodechocolate?canal=SporTV%202',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=SporTV%202',
        isProxy: false
      }
    ]
  },
  {
    id: 'sportv-3',
    name: 'SporTV 3 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/sportv3-br.png',
    currentProgram: 'Automobilismo, Tênis e Ligas Internacionais',
    quality: '720p',
    description: 'Esportes radicais, automobilismo, lutas e futebol.',
    servers: [
      {
        name: 'Servidor 1 (DASH HD)',
        url: '/api/bolodechocolate?canal=SporTV%203',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=sportv3&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/external-channel?name=SporTV%203',
        isProxy: false
      }
    ]
  },
  {
    id: 'espn-brasil',
    name: 'ESPN Brasil HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png',
    currentProgram: 'SportsCenter / Premier League & Libertadores',
    quality: '720p',
    description: 'O líder mundial em esportes com Premier League, LaLiga, NFL, NBA e debates.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=espn&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=ESPN',
        isProxy: false
      }
    ]
  },
  {
    id: 'cazetv',
    name: 'CazéTV Ao Vivo',
    category: 'Esportes',
    logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 100" width="240" height="100"><rect width="240" height="100" rx="16" fill="%23FFE600"/><text x="120" y="52" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-weight="900" font-style="italic" font-size="44" fill="%23111111" text-anchor="middle" letter-spacing="-1.5">CAZÉ</text><rect x="85" y="64" width="70" height="24" rx="6" fill="%23111111"/><text x="120" y="81" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-weight="900" font-size="16" fill="%23FFE600" text-anchor="middle" letter-spacing="4">TV</text></svg>',
    currentProgram: 'Transmissão Ao Vivo com Casimiro e Equipe',
    quality: '1080p',
    description: 'O fenômeno do YouTube e transmissões ao vivo de grandes eventos do esporte.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=CazeTV%201',
        isProxy: false
      }
    ]
  },
  {
    id: 'ge-fast',
    name: 'ge Fast (Globo Esporte)',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/ge-tv-br.png',
    currentProgram: 'Melhores Momentos, Gols da Rodada e Cobertura Esportiva 24h',
    quality: '720p',
    description: 'Canal oficial do Globo Esporte com notícias, análises e melhores momentos 24h.',
    servers: [
      {
        name: 'Servidor 1',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: true
      },
      {
        name: 'Servidor 2',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: true
      }
    ]
  },
  {
    id: 'fifa-plus',
    name: 'FIFA+ Brasil',
    category: 'Esportes',
    logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 100" width="240" height="100"><rect width="240" height="100" rx="16" fill="%230B1426"/><text x="96" y="62" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-weight="900" font-size="42" fill="%23FFFFFF" text-anchor="middle" letter-spacing="2">FIFA</text><text x="170" y="64" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-weight="900" font-size="52" fill="%2300FF87" text-anchor="middle">+</text></svg>',
    currentProgram: 'Copas do Mundo, Documentários e Jogos Históricos',
    quality: '720p',
    description: 'Transmissões oficiais da entidade máxima do futebol mundial em português.',
    servers: [
      {
        name: 'Servidor 1',
        url: 'https://e3be9ac5.wurl.com/master/f36d25e7e52f1ba8d7e56eb859c636563214f541/TEctYnJfRklGQVBsdXNQb3J0dWd1ZXNlX0hMUw/playlist.m3u8',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: 'https://e3be9ac5.wurl.com/master/f36d25e7e52f1ba8d7e56eb859c636563214f541/TEctYnJfRklGQVBsdXNQb3J0dWd1ZXNlX0hMUw/playlist.m3u8',
        isProxy: true
      }
    ]
  },
  {
    id: 'pluto-esportes',
    name: 'Pluto TV Esportes',
    category: 'Esportes',
    logo: 'https://images.pluto.tv/channels/5f32d2db0af67400077f29c4/colorLogoPNG.png',
    currentProgram: 'Programas de Esporte e Competições',
    quality: '720p',
    description: 'Canal gratuito com os melhores momentos, clássicos e competições de esportes.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=GE%20TV',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: true
      }
    ]
  },

  // --- TV ABERTA ---
  {
    id: 'globo',
    name: 'Rede Globo HD',
    category: 'TV Aberta',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/globo-br.png',
    currentProgram: 'Jornal Nacional / Novela das Nove / Futebol',
    quality: '720p',
    description: 'A maior emissora do país com jornalismo, novelas consagradas e futebol.',
    servers: [
      {
        name: 'Servidor 1',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: true
      }
    ]
  },
  {
    id: 'sbt',
    name: 'SBT HD',
    category: 'TV Aberta',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/sbt-br.png',
    currentProgram: 'Programa Silvio Santos / Novelas & UEFA Champions League',
    quality: '720p',
    description: 'A TV mais querida do Brasil com auditório, novelas e grandes torneios esportivos.',
    // Hash estático antigo (8f246fdcdd11e03e7750ed4f8e050161 + w7.embedtv.cc) morreu com 404.
    // Fonte 1 de "sbt" (138.204.86.4:8080) retorna 403 do IP da VPS Oracle.
    // Usamos fontes dinâmicas via /api/saimo-source (renovadas automaticamente):
    // oficial aovivo.maissbt.com (sbt source=2), cdn8embed FHD (sbtsp source=2) e embedTV rotativo (sbtsp source=1).
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=sbt&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=sbtsp&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/saimo-source?channel=sbtsp&source=1',
        isProxy: false
      }
    ]
  },
  {
    id: 'record-tv',
    name: 'Record TV HD',
    category: 'TV Aberta',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/record-br.png',
    currentProgram: 'Jornal da Record / Novelas Bíblicas & Paulistão / Brasileirão',
    quality: '720p',
    description: 'Jornalismo de credibilidade, reality shows e os maiores campeonatos de futebol.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=record&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Record',
        isProxy: false
      }
    ]
  },
  {
    id: 'band',
    name: 'Rede Bandeirantes (Band)',
    category: 'TV Aberta',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/band-br.png',
    currentProgram: 'Jogo Aberto / Os Donos da Bola / Fórmula 1',
    quality: '720p',
    description: 'O canal do esporte com o Craque Neto, Renata Fan e as melhores coberturas.',
    // Fontes dinâmicas via /api/saimo-source + fallback /api/external-channel
    // (source=3 retornava HTTP 404 na vistoria de 19/11/2026; source=2 e external OK).
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=band&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Band',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/saimo-source?channel=band&source=1',
        isProxy: false
      }
    ]
  },

  // --- NOTÍCIAS ---
  {
    id: 'record-news',
    name: 'Record News',
    category: 'Notícias',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/record-news-br.png',
    currentProgram: 'JR News / Notícias do Brasil e do Mundo em Tempo Real',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é CNN Brasil Money.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Record%20News',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: 'https://rnw-rn.otteravision.com/rnw/rn/rnw_rn.m3u8',
        isProxy: true
      }
    ]
  },
  {
    id: 'bmc-news',
    name: 'BM&C News',
    category: 'Notícias',
    logo: 'https://images.pluto.tv/channels/666c9c60a7efd40008f552f0/colorLogoPNG.png',
    currentProgram: 'Substituto: CNN Brasil Money — Mercado financeiro e economia',
    substituteLabel: 'CNN Brasil Money',
    quality: '720p',
    description: 'Canal especializado em finanças, cotações da bolsa, dólar e investimentos.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=CNN%20Brasil%20Money',
        isProxy: false
      }
    ]
  },

  // --- FILMES & SÉRIES ---
  {
    id: 'adrenalina-pura',
    name: 'Adrenalina Pura TV',
    category: 'Filmes & Séries',
    logo: 'https://images.pluto.tv/channels/61b790b985706b00072cb797/colorLogoPNG.png',
    currentProgram: 'Substituto: Telecine Action — Filmes de ação',
    substituteLabel: 'Telecine Action',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é Telecine Action.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Telecine%20Action',
        isProxy: false
      }
    ]
  },
  {
    id: 'filmes-suspense',
    name: 'Filmes Suspense & Mistério',
    category: 'Filmes & Séries',
    logo: 'https://images.pluto.tv/channels/5f171d3442a0500007362f22/colorLogoPNG.png',
    currentProgram: 'Substituto: Cinemax — Suspense e terror',
    substituteLabel: 'Cinemax',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é Cinemax.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Cinemax',
        isProxy: false
      }
    ]
  },
  {
    id: 'comedy-central',
    name: 'Comedy Central Ao Vivo',
    category: 'Filmes & Séries',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/comedy-central-us.png',
    currentProgram: 'Substituto: Telecine Fun — Comédias',
    substituteLabel: 'Telecine Fun',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é Telecine Fun.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Telecine%20Fun',
        isProxy: false
      }
    ]
  },

  // --- INFANTIL & ANIME ---
  {
    id: 'anime-tv',
    name: 'Pluto TV Anime Brasil',
    category: 'Infantil',
    logo: 'https://images.pluto.tv/channels/5f4fb4cf605ddf000748e16f/colorLogoPNG.png',
    currentProgram: 'Substituto: Cartoon Network — Animações',
    substituteLabel: 'Cartoon Network',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é Cartoon Network.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Cartoon%20Network',
        isProxy: false
      }
    ]
  },
  {
    id: 'kids-junior',
    name: 'Pluto TV Animações',
    category: 'Infantil',
    logo: 'https://images.pluto.tv/channels/5ffcc5130fd98c0007f2e216/colorLogoPNG.png',
    currentProgram: 'Substituto: Discovery Kids — Desenhos e aventuras',
    substituteLabel: 'Discovery Kids',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é Discovery Kids.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=Discovery%20Kids',
        isProxy: false
      }
    ]
  },
  {
    id: 'espn-5',
    name: 'ESPN 5 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png',
    currentProgram: 'Programação Esportiva e Eventos',
    quality: '720p',
    description: 'Mais opções esportivas, basquete, beisebol, futebol e debates.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=ESPN%205',
        isProxy: false
      }
    ]
  },
  {
    id: 'espn-2',
    name: 'ESPN 2 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png',
    currentProgram: 'NBA, MLB e Ligas Internacionais',
    quality: '720p',
    description: 'ESPN 2 com transmissões de esportes americanos e internacionais.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=espn2&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=espn2&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/external-channel?name=ESPN%202',
        isProxy: false
      }
    ]
  },
  {
    id: 'espn-3',
    name: 'ESPN 3 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png',
    currentProgram: 'Futebol Internacional, ATP e Ligas',
    quality: '720p',
    description: 'ESPN 3 com transmissões de futebol internacional, tênis e mais.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=ESPN%203',
        isProxy: false
      }
    ]
  },
  {
    id: 'espn-4',
    name: 'ESPN 4 HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png',
    currentProgram: 'NFL, NBA e Ligas Americanas',
    quality: '720p',
    description: 'ESPN 4 com cobertura dos principais campeonatos americanos.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=espn4&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=ESPN%204',
        isProxy: false
      }
    ]
  },
  {
    id: 'fox-sports',
    name: 'Fox Sports HD',
    category: 'Esportes',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d3/Fox_Sports_1_logo.svg/512px-Fox_Sports_1_logo.svg.png',
    currentProgram: 'Substituto: ESPN 4 — Eventos esportivos',
    substituteLabel: 'ESPN 4',
    quality: '720p',
    description: 'Canal substituto: Fox Sports virou ESPN 4 no Brasil; a transmissão exibida é ESPN 4.',
    servers: [
      {
        name: 'Servidor 1',
        // Fox Sports virou ESPN 4 no Brasil (2022) — fonte equivalente no catálogo externo
        url: '/api/external-channel?name=ESPN%204',
        isProxy: false
      }
    ]
  },
  {
    id: 'tnt-sports',
    name: 'TNT Sports HD',
    category: 'Esportes',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d0/TNT_Sports.svg/512px-TNT_Sports.svg.png',
    currentProgram: 'Substituto: ESPN 2 — NBA e ligas internacionais',
    substituteLabel: 'ESPN 2',
    quality: '720p',
    description: 'Canal substituto: a transmissão exibida é ESPN 2.',
    servers: [
      {
        name: 'Servidor 1',
        // TNT Sports não existe no catálogo externo — ESPN 2 cobre NBA/ligas (conteúdo mais próximo)
        url: '/api/external-channel?name=ESPN%202',
        isProxy: false
      }
    ]
  },
  {
    id: 'band-sports',
    name: 'Band Sports HD',
    category: 'Esportes',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/brazil/band-br.png',
    currentProgram: 'Programação Esportiva e Eventos Ao Vivo',
    quality: '720p',
    description: 'O canal de esportes do Grupo Bandeirantes.',
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/external-channel?name=BAND%20SPORTS%20HD',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: 'https://amg00716-globo-amg00716c1-tcl-br-9495.playouts.now.amagi.tv/playlist.m3u8',
        isProxy: true
      }
    ]
  },
  {
    id: 'combate',
    name: 'Combate HD',
    category: 'Esportes',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/ca/Combate_canal.svg/512px-Combate_canal.svg.png',
    currentProgram: 'Lutas, MMA, Boxe, Eventos e Pesagens',
    quality: '720p',
    description: 'O maior canal de lutas e artes marciais do Brasil.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=combate&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=Combate',
        isProxy: false
      }
    ]
  },
  {
    id: 'discovery-channel',
    name: 'Discovery Channel HD',
    category: 'Variedades',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/discovery-channel-us.png',
    currentProgram: 'Documentários, Ciência e Exploração',
    quality: '720p',
    description: 'O canal pioneiro em documentários sobre ciência, tecnologia, história e natureza.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=discoverychannel&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=discoverychannel&source=2',
        isProxy: false
      }
    ]
  },
  {
    id: 'history',
    name: 'History HD',
    category: 'Variedades',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d4/History_Channel_Logo_2021.svg/512px-History_Channel_Logo_2021.svg.png',
    currentProgram: 'Programas Históricos e Realities',
    quality: '720p',
    description: 'A história do mundo, grandes eventos e teorias fascinantes.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=history&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/external-channel?name=History',
        isProxy: false
      }
    ]
  },
  {
    id: 'animal-planet',
    name: 'Animal Planet HD',
    category: 'Variedades',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/animal-planet-us.png',
    currentProgram: 'Vida Selvagem e Natureza',
    quality: '720p',
    description: 'Programas focados na relação entre humanos e animais e na vida selvagem.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=animalplanet&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=animalplanet&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/external-channel?name=Animal%20Planet',
        isProxy: false
      }
    ]
  },
  {
    id: 'discovery-id',
    name: 'Discovery ID HD',
    category: 'Variedades',
    logo: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/investigation-discovery-us.png',
    currentProgram: 'Crimes Reais e Investigações',
    quality: '720p',
    description: 'Mistérios da vida real, crimes chocantes e grandes investigações forenses.',
    lockServers: true,
    servers: [
      {
        name: 'Servidor 1',
        url: '/api/saimo-source?channel=discoveryid&source=1',
        isProxy: false
      },
      {
        name: 'Servidor 2',
        url: '/api/saimo-source?channel=discoveryid&source=2',
        isProxy: false
      },
      {
        name: 'Servidor 3',
        url: '/api/external-channel?name=Discovery%20ID',
        isProxy: false
      }
    ]
  }
];

export type LiveServer = LiveChannel['servers'][number];

/** Remove servidores realmente idênticos (mesma URL e mesmo modo de entrega). */
export function dedupeLiveServers(servers: LiveServer[] | undefined | null): LiveServer[] {
  const seen = new Set<string>();
  const out: LiveServer[] = [];
  for (const server of servers || []) {
    if (!server || typeof server.url !== 'string' || !server.url.trim()) continue;
    const key = [server.url.trim(), server.isProxy ? 'proxy' : 'direct', server.isEmbed ? 'embed' : 'stream', server.referer || '', server.userAgent || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(server);
  }
  return out;
}

export function normalizeLiveSearchText(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function liveChannelMatchesSearch(channel: LiveChannel, query: string): boolean {
  const q = normalizeLiveSearchText(query);
  if (!q) return true;
  const haystack = [channel.name, channel.currentProgram || '', channel.description || '', channel.category, channel.substituteLabel || '']
    .map(normalizeLiveSearchText)
    .join(' ');
  return q.split(' ').every((token) => haystack.includes(token));
}

/**
 * Aplica a edição do formulário sem destruir o que ele não edita: servidores
 * além do primeiro, flags embed/DASH (url interna), fallbacks e metadados.
 * Se a URL do primeiro servidor não mudou, a lista original é preservada
 * integralmente; se mudou, só o primeiro é substituído (mantendo isEmbed
 * apenas quando a nova URL continua sendo rota interna/embed conhecida).
 */
export function mergeEditedLiveChannel(
  existing: LiveChannel | null,
  edited: { id: string; name: string; category: LiveChannel['category']; quality: LiveChannel['quality']; logo: string; streamUrl: string },
): LiveChannel {
  const streamUrl = edited.streamUrl.trim();
  if (!existing) {
    return {
      id: edited.id,
      name: edited.name.trim(),
      category: edited.category,
      quality: edited.quality,
      logo: edited.logo,
      currentProgram: 'Transmissão Ao Vivo Personalizada',
      isCustom: true,
      servers: dedupeLiveServers([
        { name: 'Servidor Proxy Play Infinity (Recomendado)', url: streamUrl, isProxy: !streamUrl.startsWith('/api/') },
        { name: 'Servidor Direto', url: streamUrl, isProxy: false },
      ]),
    };
  }
  const originalServers = dedupeLiveServers(existing.servers);
  const first = originalServers[0];
  const servers = first && first.url === streamUrl
    ? originalServers
    : dedupeLiveServers([
        {
          ...(first || { name: 'Servidor 1' }),
          name: first?.name || 'Servidor 1',
          url: streamUrl,
          // Rota interna (/api/...) não vai pelo live-stream-proxy; URL externa
          // editada pelo usuário mantém o modo proxy recomendado do formulário.
          isProxy: streamUrl.startsWith('/api/') ? false : true,
          isEmbed: streamUrl.startsWith('/api/') ? first?.isEmbed : undefined,
        },
        ...originalServers.slice(1),
      ]);
  return {
    ...existing,
    id: edited.id,
    name: edited.name.trim(),
    category: edited.category,
    quality: edited.quality,
    logo: edited.logo || existing.logo,
    isCustom: true,
    servers,
  };
}

export type LiveFreezeAction = 'reload' | 'switch' | 'wait' | 'error';

/**
 * Freeze/token expirado: 1 reload no mesmo servidor; persistindo, troca de
 * servidor após backoff (nunca reload infinito no servidor morto). Servidor
 * único recarrega no máximo 3x com backoff crescente e depois erro final.
 */
export function decideLiveFreezeRecovery(input: {
  reloadsUsed: number;
  lastReloadAt: number;
  now: number;
  hasAlternative: boolean;
}): LiveFreezeAction {
  const { reloadsUsed, lastReloadAt, now, hasAlternative } = input;
  if (reloadsUsed <= 0) return 'reload';
  const elapsed = now - lastReloadAt;
  if (hasAlternative) return elapsed >= 20000 ? 'switch' : 'wait';
  if (reloadsUsed >= 3) return 'error';
  return elapsed >= 30000 * reloadsUsed ? 'reload' : 'wait';
}

export interface DashErrorClassification {
  critical: boolean;
  manifestOrToken: boolean;
  /** Categoria 6 do Shaka: DRM/ClearKey recusado ou sem suporte. */
  drm: boolean;
  /** Categoria 3 (mídia/decode) ou 4012 (conteúdo sem suporte no navegador). */
  codecUnsupported: boolean;
}

/** Shaka: severity 2 = CRITICAL, 1 = RECOVERABLE. Manifest = categoria 4/códigos 4xxx; token = HTTP 401/403/404/410; DRM = categoria 6; mídia/decode = categoria 3. */
export function classifyDashError(detail: any): DashErrorClassification {
  if (!detail || typeof detail !== 'object') {
    return { critical: true, manifestOrToken: false, drm: false, codecUnsupported: false };
  }
  const severity = Number(detail.severity);
  const category = Number(detail.category);
  const code = Number(detail.code);
  const httpStatus = Array.isArray(detail.data) ? Number(detail.data[1]) : NaN;
  const drm = category === 6 || (code >= 6000 && code < 7000);
  const codecUnsupported = category === 3 || code === 4012;
  const manifestOrToken =
    !drm && !codecUnsupported && (
      category === 4 || (code >= 4000 && code < 5000) ||
      [401, 403, 404, 410].includes(httpStatus)
    );
  return { critical: severity !== 1, manifestOrToken, drm, codecUnsupported };
}

/**
 * Chave de identidade do canal resistente a rename de sync: sem acento,
 * sem pontuação/espaço e sem tokens de qualidade ("Globo HD", "Globo",
 * "GloboNews" x "Globo News" colapsam; número do canal é mantido —
 * "SporTV" ≠ "SporTV 2"). Bloqueio/removido gravado por id antigo
 * (`saimo-<nome normalizado>`) continua casando depois que o sync
 * renomeia o canal e o id muda — sem isso o canal bloqueado ressuscitava.
 */
const BLOCKED_KEY_QUALITY_TOKENS = new Set(['hd', 'fhd', 'full', 'uhd', '4k', 'sd', '1080p', '720p', 'ao', 'vivo', 'tv']);
export function liveChannelIdentityKey(name: string): string {
  return normalizeLiveSearchText(name || '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !BLOCKED_KEY_QUALITY_TOKENS.has(t))
    .join('');
}

/** Nome embutido num id externo (`saimo-<nome url-encoded>`); null p/ id estático. */
export function liveChannelNameFromExternalId(id: string): string | null {
  if (!id || !id.startsWith('saimo-')) return null;
  try {
    return decodeURIComponent(id.slice('saimo-'.length));
  } catch {
    return id.slice('saimo-'.length);
  }
}

/**
 * Canal está bloqueado/oculto? Casa por id exato OU pela identidade do
 * nome derivada de ids externos bloqueados (rename do sync muda o id,
 * não a identidade). Id estático bloqueado só casa exato (o nome não é
 * derivável do slug com segurança — "premiere-1" é "Premiere Clubes").
 */
export function isLiveChannelBlocked(
  channel: { id: string; name: string },
  blockedChannelIds: Iterable<string> | null | undefined,
): boolean {
  if (!channel || !blockedChannelIds) return false;
  const blockedKeys = new Set<string>();
  for (const blockedId of blockedChannelIds) {
    if (blockedId === channel.id) return true;
    const blockedName = liveChannelNameFromExternalId(blockedId);
    if (blockedName) {
      const key = liveChannelIdentityKey(blockedName);
      if (key) blockedKeys.add(key);
    }
  }
  const key = liveChannelIdentityKey(channel.name);
  return !!key && blockedKeys.has(key);
}

/**
 * Mescla a cópia custom de servidores (admin/local) com o catálogo
 * atual SEM congelar URL antiga: a cópia salva é a lista inteira do
 * momento da edição; quando o catálogo gira token/renomeia parâmetro,
 * a entrada custom correspondente (mesmo nome) herda a URL/headers
 * frescos do catálogo. Edição de verdade (outro host/path, servidor
 * novo, ordem) é preservada.
 *  - mesma rota interna (/api/external-channel, /api/bolodechocolate…):
 *    URL do catálogo (parâmetro name/canal fresco após rename).
 *  - mesmo host+path http(s): URL do catálogo (query/token fresco) +
 *    referer/userAgent frescos, mantendo flags da cópia.
 *  - resto: cópia como está.
 */
export function mergeCustomLiveServers(
  catalogueServers: LiveServer[] | undefined | null,
  customServers: LiveServer[] | undefined | null,
): LiveServer[] {
  const catalogue = dedupeLiveServers(catalogueServers);
  const custom = dedupeLiveServers(customServers);
  if (custom.length === 0) return catalogue;
  if (catalogue.length === 0) return custom;
  const usedCatalogue = new Set<number>();
  const routeBase = (url: string) => (url.startsWith('/api/') ? url.split('?')[0] : null);
  const hostPath = (url: string) => {
    try {
      const parsed = new URL(url);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return null;
    }
  };
  return custom.map((entry) => {
    const nameKey = normalizeLiveSearchText(entry.name || '');
    const matchIndex = catalogue.findIndex(
      (srv, idx) => !usedCatalogue.has(idx) && normalizeLiveSearchText(srv.name || '') === nameKey,
    );
    if (matchIndex < 0) return entry;
    usedCatalogue.add(matchIndex);
    const fresh = catalogue[matchIndex];
    if (fresh.url === entry.url) {
      // Mesma URL: headers/flags frescos do catálogo completam a cópia.
      return {
        ...entry,
        ...(fresh.referer && !entry.referer ? { referer: fresh.referer } : {}),
        ...(fresh.userAgent && !entry.userAgent ? { userAgent: fresh.userAgent } : {}),
      };
    }
    const sameInternalRoute = routeBase(entry.url) && routeBase(entry.url) === routeBase(fresh.url);
    const sameHostPath = hostPath(entry.url) && hostPath(entry.url) === hostPath(fresh.url);
    if (sameInternalRoute || sameHostPath) {
      return {
        ...entry,
        url: fresh.url,
        ...(fresh.referer ? { referer: fresh.referer } : {}),
        ...(fresh.userAgent ? { userAgent: fresh.userAgent } : {}),
      };
    }
    return entry;
  });
}

/**
 * Índice do canal adjacente (prev/next). Canal atual FORA da lista
 * (removido pelo Byte com o player aberto, snapshot atualizado): usa a
 * última posição conhecida — next é quem ocupou o lugar dele, prev é o
 * anterior a ele — em vez do salto arbitrário que currentIndex=-1
 * produzia (next=primeiro da lista, prev=penúltimo).
 */
export function resolveAdjacentChannelIndex(input: {
  listLength: number;
  currentIndex: number;
  lastKnownIndex: number;
  direction: 1 | -1;
}): number {
  const { listLength, currentIndex, lastKnownIndex, direction } = input;
  if (listLength <= 0) return -1;
  if (currentIndex >= 0) {
    return (currentIndex + direction + listLength) % listLength;
  }
  if (lastKnownIndex < 0) return direction === 1 ? 0 : listLength - 1;
  if (direction === 1) return Math.min(lastKnownIndex, listLength - 1);
  return lastKnownIndex <= 0 ? listLength - 1 : Math.min(lastKnownIndex - 1, listLength - 1);
}

export type EmbedProbeStatus = 'probing' | 'alive' | 'dead' | 'unknown';

/** Falha do próprio probe (rede/HTTP inválido) é unknown, nunca dead. */
export function embedProbeStatusFromResult(httpOk: boolean, data: any): EmbedProbeStatus {
  if (!httpOk || !data || typeof data.alive !== 'boolean') return 'unknown';
  return data.alive ? 'alive' : 'dead';
}

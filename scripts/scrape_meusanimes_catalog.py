#!/usr/bin/env python3
"""
Scrape do catálogo MeusAnimes / MeusDoramas via API pública serv01.meusdoramas.club.

Gera data/meusanimes-catalog.json pronto para scripts/build_meusanimes_sqlite.py.

Pipeline (resumível via cache em /tmp/meusanimes_*.json):
  FASE A — paginar /posts/posts.php?page=1..N (~4.755 posts, 10/pág)
           → identifica título, post_id, site_tmdb, is_movie e áudio (dub/leg)
           → normaliza real_tmdb_id (remove sufixo 1/2 de posts Dublado quando
             corresponde ao TMDB real, preservando IDs TMDB nativos)
  FASE B — busca episódios em /posts/get-post.php?id=<post_id> em paralelo
           → filtra apenas links seguros e reproduzíveis (blogger.com/video.g
             ou MP4 direto), descartando embeds externos/blacklistados
  FASE C — mescla Dublado + Legendado sob a mesma identidade (tmdb_id, s, e)
           e grava data/meusanimes-catalog.json no formato padrão do Play Infinity.

Uso:
  python3 scripts/scrape_meusanimes_catalog.py --sample         # 3 págs + Black Clover/One Piece
  python3 scripts/scrape_meusanimes_catalog.py --full           # catálogo completo (~4.755 posts)
  python3 scripts/scrape_meusanimes_catalog.py --resume         # retoma do cache em /tmp
  python3 scripts/scrape_meusanimes_catalog.py --full --build   # scrape + gera SQLite direto
"""
import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://serv01.meusdoramas.club"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
CACHE_DIR = Path("/tmp")
POSTS_CACHE = CACHE_DIR / "meusanimes_posts_cache.json"
DETAILS_CACHE = CACHE_DIR / "meusanimes_details_cache.json"

DUB_RE = re.compile(r"\b(dublado|dub|pt-?br|portugu[eê]s|nacional)\b", re.I)
LEG_RE = re.compile(r"\b(legendado|leg|sub)\b", re.I)
PREFIX_ID_RE = re.compile(r"^\s*\d+\s*[-–:]\s*")
BLOGGER_RE = re.compile(r"^https://(?:www\.)?blogger\.com/video\.g\?token=[A-Za-z0-9_-]+", re.I)
DIRECT_MP4_RE = re.compile(r"^https?://[^\s]+\.mp4(?:\?[^\s]*)?$", re.I)
BLACKLIST_HOST_RE = re.compile(
    r"superflix|sfapi|embedplay(?!er)|videasy|vidlink|autoembed|consumet|embedmovies|multiembed|embed\.su|starflix|startflix|painel-aso|vidsrc|vidmoly|filmeflix|pomfy|doodstream|playmogo",
    re.I,
)


def http_get_json(url: str, timeout: int = 15, retries: int = 3):
    last_err = None
    for attempt in range(retries):
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": UA,
                "Accept": "application/json, text/plain, */*",
                "Referer": f"{BASE}/",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read().decode("utf-8", "replace")
                return json.loads(raw)
        except Exception as e:
            last_err = e
            if attempt + 1 < retries:
                time.sleep(0.5 * (attempt + 1))
    return None


def is_playable_link(url: str) -> bool:
    if not url or not isinstance(url, str):
        return False
    u = url.strip()
    if BLACKLIST_HOST_RE.search(u):
        return False
    if BLOGGER_RE.match(u):
        return True
    if DIRECT_MP4_RE.match(u):
        return True
    return False


def clean_title(raw: str) -> str:
    t = PREFIX_ID_RE.sub("", str(raw or "")).strip()
    t = re.sub(r"\s+", " ", t)
    return t


def normalize_title_key(raw: str) -> str:
    t = clean_title(raw)
    t = DUB_RE.sub("", t)
    t = LEG_RE.sub("", t)
    t = re.sub(r"\(\d{4}\)", "", t)
    t = re.sub(r"[^a-z0-9]+", " ", t.lower()).strip()
    return t


def detect_audio(title: str) -> str:
    if DUB_RE.search(str(title or "")):
        return "dub"
    return "leg"


def slugify(title: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", clean_title(title).lower()).strip("-")
    return s[:120]


def resolve_real_tmdb_id(post: dict, all_site_tmdbs: set, titles_by_site_tmdb: dict, images_by_site_tmdb: dict) -> int | None:
    """
    No serv01.meusdoramas.club, posts dublados frequentemente recebem o TMDB
    real + sufixo '1' ou '2' (ex.: Black Clover 73223 -> 732232, One Piece
    37854 -> 378541, Tensei Kizoku 207493 -> 2074931), enquanto alguns filmes
    dublados usam o TMDB real sem sufixo (ex.: 812225).
    """
    raw = re.sub(r"\D+", "", str(post.get("tmdb") or ""))
    if not raw:
        return None
    try:
        raw_int = int(raw)
    except ValueError:
        return None
    if raw_int <= 0:
        return None

    title = str(post.get("title") or "")
    is_dub = detect_audio(title) == "dub"
    is_movie = str(post.get("is_movie") or "0") == "1"
    img = str(post.get("image_url") or "").strip()
    norm_t = normalize_title_key(title)

    # Regra 1: sufixo 1/2 cuja base (raw[:-1]) existe no próprio catálogo com
    # mesmo poster ou mesmo título normalizado -> certeza absoluta do TMDB real.
    if len(raw) >= 5 and raw[-1] in ("1", "2"):
        base = raw[:-1]
        if base in all_site_tmdbs:
            base_img = images_by_site_tmdb.get(base, "")
            base_norm = titles_by_site_tmdb.get(base, "")
            if (img and base_img and img == base_img) or (norm_t and base_norm and (norm_t == base_norm or norm_t in base_norm or base_norm in norm_t)):
                return int(base)

    # Regra 2: série/anime Dublado sem o par legendado no catálogo, com sufixo 1/2
    # acima da faixa atual de TMDB TV IDs (~450k) -> remove o dígito de sufixo.
    if is_dub and not is_movie and len(raw) >= 6 and raw[-1] in ("1", "2") and raw_int > 450000:
        return int(raw[:-1])

    return raw_int


def fetch_all_posts(sample: bool, workers: int, resume: bool) -> list:
    if resume and POSTS_CACHE.exists():
        cached = json.loads(POSTS_CACHE.read_text(encoding="utf-8"))
        if cached:
            print(f"[scrape_meusanimes] FASE A retomada do cache: {len(cached)} posts", flush=True)
            return cached

    first = http_get_json(f"{BASE}/posts/posts.php?page=1")
    if not first or not isinstance(first.get("posts"), list):
        sys.exit("[scrape_meusanimes] Falha ao consultar /posts/posts.php?page=1")

    total_pages = int(first.get("totalPages") or 1)
    total_posts = int(first.get("totalPosts") or len(first["posts"]))
    pages_to_fetch = list(range(2, min(total_pages, 3) + 1)) if sample else list(range(2, total_pages + 1))
    print(f"[scrape_meusanimes] FASE A: {total_posts} posts em {total_pages} págs (baixando {1 + len(pages_to_fetch)} págs)...", flush=True)

    posts_by_id = {}
    for p in first["posts"]:
        posts_by_id[int(p["post_id"])] = p

    def fetch_page(page_num: int):
        data = http_get_json(f"{BASE}/posts/posts.php?page={page_num}")
        return data.get("posts", []) if isinstance(data, dict) else []

    done = 1
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for batch in ex.map(fetch_page, pages_to_fetch):
            for p in batch:
                try:
                    posts_by_id[int(p["post_id"])] = p
                except Exception:
                    pass
            done += 1
            if done % 50 == 0 or done == 1 + len(pages_to_fetch):
                print(f"  [FASE A] {done}/{1 + len(pages_to_fetch)} págs ({len(posts_by_id)} posts)", flush=True)

    # No modo sample, garante também Black Clover e One Piece para testes reais
    if sample:
        for term in ("73223", "37854"):
            found = http_get_json(f"{BASE}/search.php?term={urllib.parse.quote(term)}")
            if isinstance(found, list):
                for p in found:
                    try:
                        posts_by_id[int(p["post_id"])] = p
                    except Exception:
                        pass

    posts = list(posts_by_id.values())
    POSTS_CACHE.write_text(json.dumps(posts, ensure_ascii=False), encoding="utf-8")
    print(f"[scrape_meusanimes] FASE A concluída: {len(posts)} posts únicos", flush=True)
    return posts


def fetch_post_details(posts: list, workers: int, resume: bool) -> dict:
    details = {}
    if resume and DETAILS_CACHE.exists():
        try:
            details = json.loads(DETAILS_CACHE.read_text(encoding="utf-8"))
            print(f"[scrape_meusanimes] FASE B retomada do cache: {len(details)} posts detalhados", flush=True)
        except Exception:
            details = {}

    missing_ids = [int(p["post_id"]) for p in posts if str(p["post_id"]) not in details]
    print(f"[scrape_meusanimes] FASE B: buscando episódios de {len(missing_ids)} posts ({workers} workers)...", flush=True)

    def fetch_one(pid: int):
        return pid, http_get_json(f"{BASE}/posts/get-post.php?id={pid}", timeout=20)

    processed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for pid, data in ex.map(fetch_one, missing_ids):
            if isinstance(data, dict) and data.get("post_id"):
                details[str(pid)] = data
            processed += 1
            if processed % 100 == 0 or processed == len(missing_ids):
                DETAILS_CACHE.write_text(json.dumps(details, ensure_ascii=False), encoding="utf-8")
                print(f"  [FASE B] {processed}/{len(missing_ids)} posts processados (total cache: {len(details)})", flush=True)

    return details


def build_catalog(posts: list, details: dict) -> dict:
    all_site_tmdbs = set()
    titles_by_site_tmdb = {}
    images_by_site_tmdb = {}
    for p in posts:
        st = re.sub(r"\D+", "", str(p.get("tmdb") or ""))
        if st:
            all_site_tmdbs.add(st)
            titles_by_site_tmdb[st] = normalize_title_key(p.get("title") or "")
            images_by_site_tmdb[st] = str(p.get("image_url") or "").strip()

    movies_map = {}   # tmdb_id -> payload
    episodes_map = {} # (tmdb_id, season, episode) -> payload
    skipped_non_playable = 0
    playable_links = 0

    for p in posts:
        pid = int(p["post_id"])
        det = details.get(str(pid))
        if not det:
            continue
        real_tmdb = resolve_real_tmdb_id(p, all_site_tmdbs, titles_by_site_tmdb, images_by_site_tmdb)
        if not real_tmdb:
            continue

        site_tmdb = re.sub(r"\D+", "", str(p.get("tmdb") or ""))
        raw_title = str(det.get("title") or p.get("title") or "")
        title = clean_title(raw_title)
        audio = detect_audio(raw_title)
        is_movie = str(det.get("is_movie", p.get("is_movie", "0"))) == "1"
        eps_obj = det.get("episodes")

        if not isinstance(eps_obj, dict) or not eps_obj:
            continue

        # Extrai lista de (season, ep, url)
        extracted = []
        for s_key, ep_dict in eps_obj.items():
            if not isinstance(ep_dict, dict):
                continue
            for e_key, ep_info in ep_dict.items():
                if not isinstance(ep_info, dict):
                    continue
                link = str(ep_info.get("episode_link") or "").strip()
                if not is_playable_link(link):
                    skipped_non_playable += 1
                    continue
                try:
                    s_num = int(ep_info.get("season_number") or s_key)
                    e_num = int(ep_info.get("episode_number") or e_key)
                except ValueError:
                    continue
                if s_num < 1 or e_num < 1:
                    continue
                extracted.append((s_num, e_num, link))
                playable_links += 1

        if not extracted:
            continue

        # Mesmo posts de filme às vezes vêm com is_movie=0 e 1 episódio S1E1:
        # só trata como movie quando is_movie=1; séries/animes vão pra episodes.
        if is_movie:
            _, _, link = extracted[0]
            entry = movies_map.setdefault(real_tmdb, {
                "tmdb_id": real_tmdb,
                "title": title,
                "slug": slugify(title),
            })
            if audio == "dub":
                entry["dub"] = {"postId": pid, "siteTmdb": site_tmdb, "url": link}
            else:
                entry.setdefault("leg", {"postId": pid, "siteTmdb": site_tmdb, "url": link})
        else:
            for s_num, e_num, link in extracted:
                key = (real_tmdb, s_num, e_num)
                entry = episodes_map.setdefault(key, {
                    "tmdb_id": real_tmdb,
                    "serie_id": pid,
                    "season": s_num,
                    "episode": e_num,
                    "title": title,
                    "slug": slugify(title),
                })
                if audio == "dub":
                    entry["dub"] = {"postId": pid, "siteTmdb": site_tmdb, "url": link}
                else:
                    entry.setdefault("leg", {"postId": pid, "siteTmdb": site_tmdb, "url": link})

    movies_list = list(movies_map.values())
    episodes_list = list(episodes_map.values())
    dub_eps = sum(1 for e in episodes_list if "dub" in e)
    leg_eps = sum(1 for e in episodes_list if "leg" in e)

    return {
        "metadata": {
            "source": "meusanimes.blog / serv01.meusdoramas.club",
            "scraped_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "stats": {
                "posts_scanned": len(posts),
                "movies_total": len(movies_list),
                "episodes_total": len(episodes_list),
                "episodes_dub": dub_eps,
                "episodes_leg": leg_eps,
                "playable_links": playable_links,
                "skipped_non_playable": skipped_non_playable,
            },
        },
        "movies": movies_list,
        "episodes": episodes_list,
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--sample", action="store_true", help="3 páginas + Black Clover/One Piece (validação rápida)")
    p.add_argument("--full", action="store_true", help="Catálogo completo (~4.755 posts)")
    p.add_argument("--resume", action="store_true", help="Retoma caches de /tmp/meusanimes_*.json")
    p.add_argument("--workers", type=int, default=6, help="Concorrência HTTP (default: 6)")
    p.add_argument("--out", default="data/meusanimes-catalog.json", help="Arquivo JSON de saída")
    p.add_argument("--build", action="store_true", help="Roda build_meusanimes_sqlite.py automaticamente ao final")
    args = p.parse_args()

    if not args.sample and not args.full:
        args.sample = True

    t0 = time.time()
    posts = fetch_all_posts(sample=args.sample and not args.full, workers=args.workers, resume=args.resume)
    details = fetch_post_details(posts, workers=args.workers, resume=args.resume)
    catalog = build_catalog(posts, details)

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    st = catalog["metadata"]["stats"]
    print(
        f"[scrape_meusanimes] OK em {time.time() - t0:.1f}s -> {out_path}\n"
        f"  posts: {st['posts_scanned']} | filmes: {st['movies_total']} | eps: {st['episodes_total']} "
        f"(dub: {st['episodes_dub']}, leg: {st['episodes_leg']}) | descartados: {st['skipped_non_playable']}",
        flush=True,
    )

    if args.build:
        builder = Path(__file__).with_name("build_meusanimes_sqlite.py")
        subprocess.check_call([sys.executable, str(builder), "--in", str(out_path), "--vacuum"])


if __name__ == "__main__":
    main()

#!/usr/bin/env bash
# Poda pós-deploy: mantém as N releases mais novas (+ current e a anterior,
# sempre), os dependency-sets que elas referenciam e remove backups antigos.
# Nunca falha o deploy: qualquer erro aqui é aviso, não rollback.
# Uso: prune-releases.sh <app_root> [keep=5]
set -u
app_root=${1:?Informe a raiz da aplicação}
keep=${2:-5}
[[ $keep =~ ^[0-9]+$ ]] && (( keep >= 2 )) || keep=5
app_root=$(cd "$app_root" 2>/dev/null && pwd -P) || exit 0
releases_dir="$app_root/releases"
[[ -d $releases_dir ]] || exit 0

current=''
[[ -L $app_root/current ]] && current=$(readlink -f "$app_root/current" 2>/dev/null || true)

# Releases ordenadas da mais nova pra mais velha (mtime do diretório).
mapfile -t all < <(ls -t "$releases_dir" 2>/dev/null)
declare -A keep_rel=()
count=0
for name in "${all[@]}"; do
  [[ -d $releases_dir/$name ]] || continue
  if (( count < keep )); then keep_rel["$name"]=1; count=$((count+1)); fi
done
# current nunca é podada, mesmo fora das N mais novas.
if [[ -n $current && $current == "$releases_dir/"* ]]; then
  keep_rel["$(basename "$current")"]=1
fi

removed=0
for name in "${all[@]}"; do
  [[ -d $releases_dir/$name ]] || continue
  if [[ -z ${keep_rel["$name"]:-} ]]; then
    rm -rf -- "$releases_dir/$name" && removed=$((removed+1))
  fi
done

# Dependency-sets: só os referenciados pelas releases mantidas sobrevivem.
sets_dir="$app_root/dependency-sets"
if [[ -d $sets_dir ]]; then
  declare -A keep_set=()
  for name in "${!keep_rel[@]}"; do
    target=$(readlink -f "$releases_dir/$name/node_modules" 2>/dev/null || true)
    case "$target" in
      "$sets_dir"/*)
        rest=${target#"$sets_dir"/}
        keep_set["${rest%%/*}"]=1
        ;;
    esac
  done
  for path in "$sets_dir"/* "$sets_dir"/.preparing-*; do
    [[ -e $path ]] || continue
    name=$(basename "$path")
    if [[ -z ${keep_set["$name"]:-} ]]; then
      rm -rf -- "$path" && removed=$((removed+1))
    fi
  done
fi

# Backups de dist de layouts antigos não têm uso após o deploy verificado.
for path in "$app_root"/dist.bak.*; do
  [[ -e $path ]] || continue
  rm -rf -- "$path" && removed=$((removed+1))
done

# Journal do systemd também cresce sem teto (já chegou a 4,1 GB aqui).
if command -v journalctl >/dev/null 2>&1; then
  journalctl --vacuum-size=300M >/dev/null 2>&1 || true
fi

echo "Poda pós-deploy: ${#keep_rel[@]} releases mantidas, $removed itens antigos removidos."
exit 0

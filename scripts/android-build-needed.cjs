// Trava inteligente do Build Android.
//
// O app é Capacitor com server.url remoto (capacitor.config.ts): o
// WebView carrega https://play-infinity.stream, então mudança web/
// servidor chega ao app instalado sem novo APK/AAB. Só gera Android
// quando a mudança toca o que é empacotado/nativo e NÃO atualiza
// via web:
//   - android/** (código nativo, manifesto, res, versionCode/Name,
//     google-services.json, gradle)
//   - capacitor.config.* (server.url, errorPath, plugins declarados)
//   - public/offline.html (única página local empacotada, errorPath)
//   - assets/** (icon.png/splash.png que geram os recursos nativos)
//   - dependência Capacitor/plugin nativo no package.json/lock
//   - o próprio workflow build-android.yml e o gerador de banner TV
//
// Fail-safe: caminho desconhecido DISPARA o build. Só não dispara o
// que está explicitamente na lista segura (web, servidor, testes,
// docs). Na dúvida, builda — APK a mais é chato, correção nativa
// presa sem publicar é pior.
//
// Uso no CI:
//   node scripts/android-build-needed.cjs --before <sha> --after <sha>
//     [--event push|workflow_dispatch]
// Escreve needed=true|false e reason=... no stdout e no GITHUB_OUTPUT.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const TRIGGER_PATTERNS = [
  /^android\//,
  /^capacitor\.config\./,
  /^public\/offline\.html$/,
  /^assets\//,
  /^\.github\/workflows\/build-android\.yml$/,
  /^scripts\/generate-tv-banner\.cjs$/,
];

const SAFE_PATTERNS = [
  /^src\//,
  /^server\//,
  /^server\.ts$/,
  /^tests\//,
  /^docs\//,
  /^worker\//,
  /^public\//, // exceto offline.html, já capturado acima
  /^index\.html$/,
  /^vite\.config\./,
  /^tailwind\.config\./,
  /^tsconfig.*\.json$/,
  /^firestore\.rules$/,
  /^firebase\.json$/,
  /^ecosystem\.config\.cjs$/,
  /^\.github\/workflows\/(main|smoke-post-deploy|sync-drive|sync-meusanimes-sqlite)\.yml$/,
  /^scripts\//, // exceto generate-tv-banner, capturado acima
  /\.md$/,
  /^\.nvmrc$/,
  /^\.gitignore$/,
  /^data\//,
];

// Dependência nativa = qualquer pacote Capacitor/plugin. O nome de
// todo plugin Capacitor contém "capacitor" (@capacitor/*,
// @capacitor-firebase/*, @caprockapps/capacitor-*); se um plugin
// futuro não contiver, ele cai no fail-safe pelo lockfile? Não:
// adicione o padrão aqui ao adotar plugin com outro nome.
const NATIVE_DEP = /capacitor/i;

function classifyPath(file) {
  if (TRIGGER_PATTERNS.some((re) => re.test(file))) return 'trigger';
  if (file === 'package.json' || file === 'package-lock.json') return 'deps';
  if (SAFE_PATTERNS.some((re) => re.test(file))) return 'safe';
  return 'unknown'; // fail-safe: dispara
}

function nativeDeps(pkg) {
  const out = {};
  for (const field of ['dependencies', 'devDependencies']) {
    for (const [name, version] of Object.entries(pkg[field] || {})) {
      if (NATIVE_DEP.test(name)) out[name] = version;
    }
  }
  return out;
}

// true se alguma dependência nativa foi adicionada/removida/mudou de
// versão entre os dois package.json. Bump de version do próprio app
// e dependência web NÃO disparam.
function nativeDepsChanged(beforePkg, afterPkg) {
  const a = nativeDeps(beforePkg || {});
  const b = nativeDeps(afterPkg || {});
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const name of names) {
    if (a[name] !== b[name]) return name;
  }
  return null;
}

// changedFiles: lista de caminhos. depsChanged: nome da dependência
// nativa que mudou (ou null). lockMentionsNative: diff do lockfile
// cita pacote capacitor (transitiva nativa pode ter mudado).
function decide({ event, changedFiles, depsChanged, lockMentionsNative }) {
  if (event === 'workflow_dispatch') {
    return { needed: true, reason: 'disparo manual (workflow_dispatch) sempre builda' };
  }
  if (!changedFiles || changedFiles.length === 0) {
    return { needed: true, reason: 'sem lista de arquivos (fail-safe: builda)' };
  }
  for (const file of changedFiles) {
    const kind = classifyPath(file);
    if (kind === 'trigger') {
      return { needed: true, reason: `${file} é nativo/empacotado e não atualiza via web` };
    }
    if (kind === 'unknown') {
      return { needed: true, reason: `${file} não está na lista segura (fail-safe: builda)` };
    }
  }
  if (depsChanged) {
    return { needed: true, reason: `dependência nativa ${depsChanged} mudou no package.json` };
  }
  if (lockMentionsNative) {
    return { needed: true, reason: 'package-lock.json mudou em pacote capacitor' };
  }
  return {
    needed: false,
    reason: 'só web/servidor/testes/docs — o app Capacitor carrega o site remoto e já recebe sem novo APK/AAB',
  };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function pkgAt(rev) {
  try {
    return JSON.parse(git(['show', `${rev}:package.json`]));
  } catch {
    return null;
  }
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : '';
  };
  const event = arg('--event') || 'push';
  const before = arg('--before');
  const after = arg('--after') || 'HEAD';

  let result;
  if (event === 'workflow_dispatch') {
    result = decide({ event });
  } else if (!before || /^0+$/.test(before)) {
    result = { needed: true, reason: 'push sem commit anterior (fail-safe: builda)' };
  } else {
    const changedFiles = git(['diff', '--name-only', before, after])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    let depsChanged = null;
    let lockMentionsNative = false;
    if (changedFiles.includes('package.json')) {
      depsChanged = nativeDepsChanged(pkgAt(before), pkgAt(after));
    }
    if (!depsChanged && changedFiles.includes('package-lock.json')) {
      const diff = git(['diff', '-U0', before, after, '--', 'package-lock.json']);
      lockMentionsNative = /^[+-].*capacitor/im.test(diff);
    }
    result = decide({ event, changedFiles, depsChanged, lockMentionsNative });
  }

  console.log(`needed=${result.needed}`);
  console.log(`reason=${result.reason}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `needed=${result.needed}\nreason=${result.reason}\n`,
    );
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { classifyPath, nativeDepsChanged, decide };

// Auditoria v200 (snapshot completo): mic TV sob demanda, APK não
// perdido por avanço web, download intent restrito, SQLite atômico
// e higiene nativa/patch órfão.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
const roku = read('android/app/src/main/java/com/playinfinity/app/RokuDiscoveryPlugin.java');
const buildYml = read('.github/workflows/build-android.yml');
const syncYml = read('.github/workflows/sync-sqlite-catalogs.yml');

test('mic: TV sem prompt no boot, pedido do SO ao acionar voz', () => {
  assert.match(main, /!isTelevisionDevice\(\)[\s\S]{0,200}RECORD_AUDIO/);
  assert.match(main, /pendingAudioPermissionRequest = request/);
  assert.match(main, /ActivityCompat\.requestPermissions\(MainActivity\.this,[\s\S]{0,160}RECORD_AUDIO/);
  assert.match(main, /onRequestPermissionsResult[\s\S]{0,700}request\.grant\(resources\)/);
  assert.match(main, /onDestroy\(\)[\s\S]{0,500}pendingAudioPermissionRequest\.deny\(\)/);
});

test('APK: avanço só web publica, avanço nativo desiste', () => {
  // fetch-depth precisa estar indentado sob `with:` (10 espaços);
  // indentação errada já quebrou o workflow uma vez (de6beb1).
  const fetchDepths = buildYml.match(/^.*fetch-depth:.*$/gm) || [];
  assert.ok(fetchDepths.length >= 2, 'fetch-depth nos dois checkouts');
  for (const line of fetchDepths) assert.equal(line, '          fetch-depth: 0');
  assert.match(buildYml, /android-build-needed\.cjs --event push --before "\$GITHUB_SHA" --after "\$REMOTE_SHA"/);
  assert.match(buildYml, /if \[ "\$NEEDED" = "true" \]/);
  assert.doesNotMatch(buildYml, /REMOTE_SHA" != "\$GITHUB_SHA" \]; then\n\s+echo "::warning::A branch/);
});

test('download listener só https de host confiável', () => {
  assert.match(main, /"https"\.equalsIgnoreCase\(scheme\)/);
  assert.match(main, /"play-infinity\.stream"\.equals\(host\)/);
  assert.match(main, /CATEGORY_BROWSABLE/);
  assert.match(main, /uri\.getUserInfo\(\) != null/);
});

test('SQLite instala por rename no mesmo diretório, com trap', () => {
  assert.match(syncYml, /trap cleanup_sqlite_tmp EXIT/);
  assert.match(syncYml, /local tmp="\$APP_ROOT\/data\/\.\$\{STAMP\}-\$\{db_name\}\.tmp"/);
  assert.match(syncYml, /sudo mv -f "\$tmp" "\$APP_ROOT\/data\/\$\{db_name\}"/);
  // AniDigital: tmp no mesmo diretório, literal ou via $out apontando pra ele.
  assert.match(syncYml, /(--out "\$APP_ROOT\/data\/\.\$\{STAMP\}-anidigital-catalog\.db\.tmp"|out="\$APP_ROOT\/data\/\.\$\{STAMP\}-anidigital-catalog\.db\.tmp"[\s\S]{0,200}--out "\$out"[\s\S]{0,200}sudo mv -f "\$out" "\$APP_ROOT\/data\/anidigital-catalog\.db")/);
  assert.doesNotMatch(syncYml, /sudo mv -f "\/tmp\/\$\{STAMP\}-/);
});

test('higiene: volatile, Roku disconnect/IP/format, patch órfão fora', () => {
  assert.match(main, /public static volatile boolean isVideoPlaying/);
  assert.match(roku, /finally \{\s+conn\.disconnect\(\);/);
  assert.match(roku, /Invalid Roku IP/);
  assert.match(roku, /URLEncoder\.encode\(\s+call\.getString\("format"/);
  assert.equal(fs.existsSync(path.join(root, 'server/services/byse/core.ts.patch')), false);
});

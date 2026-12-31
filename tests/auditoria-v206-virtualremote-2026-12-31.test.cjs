// Auditoria v206: VirtualRemote oculto (player/fullscreen) não pode
// manter keydown/pointerdown interceptando o player, avoidLift
// recalcula ao voltar, e fullscreenchange é ouvido em document.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'src/components/VirtualRemote.tsx'), 'utf8');

test('isSuppressed cobre hidden/fullscreen/player', () => {
  assert.match(src, /const isSuppressed = Boolean\(isHidden \|\| isFullscreen \|\| isPlayerActive\);/);
});

test('keydown e pointerdown desligam quando suprimido', () => {
  assert.match(src, /if \(!isOpen \|\| isSuppressed\) return;\s*\n\s*const handleKeyDown/);
  assert.match(src, /if \(!isOpen \|\| isSuppressed\) \{/);
  assert.equal((src.match(/\}, \[isOpen, isSuppressed\]\);/g) || []).length, 2);
});

test('avoidLift zera suprimido e recalcula ao voltar', () => {
  assert.match(src, /if \(position \|\| isSuppressed\) \{\s*\n\s*setAvoidLift\(0\);/);
  assert.match(src, /\}, \[isOpen, position, side, isSuppressed\]\);/);
});

test('fullscreenchange em document, nunca window', () => {
  for (const ev of ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']) {
    assert.match(src, new RegExp(`document\\.addEventListener\\('${ev}'`));
    assert.match(src, new RegExp(`document\\.removeEventListener\\('${ev}'`));
    assert.doesNotMatch(src, new RegExp(`window\\.(add|remove)EventListener\\('${ev}'`));
  }
});

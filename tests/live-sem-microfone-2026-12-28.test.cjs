// Pedido de Near (2026-12-28): sem ícone de microfone no player da TV
// ao vivo. Busca por voz (home/global e campo da página Live) e comando
// de voz do player VOD continuam.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('player Live sem botão/feedback de voz nem parser morto', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.doesNotMatch(live, /toggleLiveVoice|isVoiceListening|voiceFeedback|Comando de voz do canal/);
  assert.doesNotMatch(live, /from 'lucide-react'[^;]*\bMic\b/s);
  assert.doesNotMatch(live, /liveVoiceCommands|startVoiceCapture/);
  // O <video> do Live continua sem key (mini player não remonta)
  assert.doesNotMatch(live, /<video[^>]*\bkey=/);
});

test('busca por voz e voz do VOD intactas', () => {
  assert.match(read('src/App.tsx'), /Buscar por voz/);
  assert.match(read('src/components/LiveTvPage.tsx'), /Pesquisar canal por voz/);
  assert.match(read('src/hooks/useVoiceSearch.ts'), /startVoiceCapture/);
  assert.match(read('src/hooks/usePlayerVoiceAssistant.ts'), /voiceCapture|VoiceCapture/);
});

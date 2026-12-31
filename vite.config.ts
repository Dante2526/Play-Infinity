// Tailwind v3 handled by PostCSS
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';
import browserslist from 'browserslist';
import { browserslistToTargets } from 'lightningcss';

/**
 * Impede que catálogos SQLite (.db/.db-wal/.db-shm) gerados localmente em
 * public/data/ vazem para dist/data/ durante `vite build` (ex.: saimo-catalog.db ~104 MB).
 */
function excludePublicSqliteArtifacts(): Plugin {
  return {
    name: 'exclude-public-sqlite-artifacts',
    closeBundle() {
      const distDataDir = path.resolve(__dirname, 'dist', 'data');
      if (!fs.existsSync(distDataDir)) return;
      for (const entry of fs.readdirSync(distDataDir)) {
        if (/\.db(-wal|-shm)?$/i.test(entry)) {
          try {
            fs.unlinkSync(path.join(distDataDir, entry));
          } catch {}
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [react(), excludePublicSqliteArtifacts()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    css: {
      lightningcss: {
        targets: browserslistToTargets(browserslist('>= 0.5%, last 2 versions, not dead, Chrome >= 87, Safari >= 14, iOS >= 14, Edge >= 88')),
      },
    },

    build: {
      cssMinify: 'lightningcss' as const,
      target: 'es2022',
      rollupOptions: {
        output: {
          // Função (não objeto): a forma objeto só casava o entry do
          // pacote — react-dom/client + scheduler (~540 kB de fonte)
          // caíam no chunk index e eram rebaixados a cada release
          // (hash do index muda sempre). Aqui o vendor fica estável
          // entre releases e o cache imutável segura.
          // firebase/storage e messaging ficam FORA de propósito:
          // são lazy (chunk próprio) e não podem entrar no preload.
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor_react';
            if (/node_modules\/(firebase\/(app|auth|firestore)|@firebase\/(app|auth|firestore|util|component|logger|webchannel-wrapper)|re2js|idb)\//.test(id)) return 'vendor_firebase';
            if (/node_modules\/(motion|motion-dom|motion-utils|framer-motion)\//.test(id)) return 'vendor_motion';
            // lucide SEM chunk forcado: forcava ~100 icones de paginas lazy
            // (Admin/Player) no preload do boot; sem isso, icone segue o chunk dono.
            if (id.includes('node_modules/hls.js/')) return 'vendor_player';
            return undefined;
          }
        }
      }
    },
    server: {
      proxy: {
        '/api': {
          target: 'http://localhost:3000',
          changeOrigin: true
        }
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        ignored: [
          '**/data/**',
          '**/scratch/**',
          '**/*.tmp*',
          '**/*.log',
          '**/.system_generated/**',
        ],
      },
    },
  };
});

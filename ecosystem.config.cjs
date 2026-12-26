const fs = require('node:fs');
const path = require('node:path');
const current = path.join(__dirname, 'current');
// Resolve the symlink once. Old workers keep their own immutable working dir.
const releaseDir = fs.realpathSync(process.env.PLAY_INFINITY_RELEASE_DIR ||
  (fs.existsSync(current) ? current : __dirname));
const configuredDrain = Number(process.env.APP_DRAIN_TIMEOUT_MS);
const drainTimeout = Number.isSafeInteger(configuredDrain) && configuredDrain > 0
  ? configuredDrain : 20 * 1000;

module.exports = {
  apps: [
    {
      name: "play-infinity-app",
      cwd: releaseDir,
      script: path.join(releaseDir, "dist/server.cjs"),
      instances: 2,
      exec_mode: "cluster",
      wait_ready: true,
      listen_timeout: 30000,
      kill_timeout: drainTimeout + 30000,
      // Heap por worker: o código inteiro pressupõe 384 MB
      // (boundedCache, npm start), mas o PM2 subia sem teto — numa
      // VPS de 1 GB com 2 workers, um vazamento lento só parava no
      // OOM do sistema. max_memory_restart em 380M recicla o worker
      // individual em zero-downtime antes de empurrar a VPS para swap
      // thrashing (uso normal ~170 MB/worker).
      node_args: "--max-old-space-size=384",
      max_memory_restart: "380M",
      env: {
        NODE_ENV: "production",
        PORT: Number(process.env.PLAY_INFINITY_PORT || 3000),
        APP_DRAIN_TIMEOUT_MS: String(drainTimeout),
        APP_RELEASE_ID: fs.existsSync(current) || process.env.PLAY_INFINITY_RELEASE_DIR
          ? path.basename(releaseDir) : 'legacy',
        APP_ASSET_DIR: path.join(__dirname, 'shared-assets')
      }
    }
  ]
};

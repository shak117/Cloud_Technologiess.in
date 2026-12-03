/**
 * Cloud Technologies — PM2 Ecosystem Configuration
 * Manages the production Express API server under PM2 on Hostinger KVM 2 VPS.
 * Single fork-mode instance bound strictly to loopback 127.0.0.1:5000.
 */

module.exports = {
  apps: [
    {
      name: 'cloudtech-api',
      script: './server/server.js',
      cwd: '/var/www/cloudtechnologies',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      time: true,
      error_file: '/var/log/pm2/cloudtech-error.log',
      out_file: '/var/log/pm2/cloudtech-out.log',
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        PORT: 5000,
        HOST: '127.0.0.1',
        ENV_FILE: '/etc/cloudtechnologies/server.env',
        DATA_DIR: '/var/lib/cloudtechnologies/data',
        UPLOADS_DIR: '/var/lib/cloudtechnologies/uploads'
      }
    }
  ]
};

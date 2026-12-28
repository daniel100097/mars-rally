import { defineConfig, type Plugin } from 'vite';
import { relay } from './server/relay.mjs';

/** Rooms for playing together, on the same port as the page. */
const rooms: Plugin = {
  name: 'rooms',
  configureServer: (s) => void (s.httpServer && relay(s.httpServer)),
  configurePreviewServer: (s) => void relay(s.httpServer),
};

export default defineConfig({
  base: './',
  plugins: [rooms],
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  worker: { format: 'es' },
  server: { host: true, port: 5173 },
  // `npm start`: any host name, so it can sit behind a domain or a tunnel
  preview: { host: true, port: Number(process.env.PORT) || 4173, allowedHosts: true },
});

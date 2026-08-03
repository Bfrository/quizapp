/**
 * server/index.js
 * -----------------------------------------------------------------------------
 * Entry point: static file serving + Socket.io, and nothing else.
 *
 * All the interesting parts live elsewhere:
 *   server/state/gameState.js  the rules of the game
 *   server/sockets/            the wire protocol
 *   shared/                    constants used by both server and browser
 */

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const config = require('./config');
const store = require('./state/store');
const gameState = require('./state/gameState');
const { registerSocketHandlers } = require('./sockets');
const { lanUrls } = require('./util/joinLink');

const app = express();

// The browser client. `/` serves public/index.html.
app.use(express.static(path.join(__dirname, '..', 'public')));

// The shared/ modules are loaded by the browser too (as plain <script> tags
// that attach to window.Quiz), so they must be reachable over HTTP. Serving the
// same files to both sides is what keeps event names and validation in sync.
app.use('/shared', express.static(path.join(__dirname, '..', 'shared')));

/** Tiny liveness/debug endpoint. */
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptimeSeconds: Math.round(process.uptime()),
    rooms: store.count(),
  });
});

const server = http.createServer(app);
const io = new Server(server, {
  // Drawings are sent as PNG data URLs, which are far bigger than Socket.io's
  // 1 MB default.
  maxHttpBufferSize: config.MAX_SOCKET_MESSAGE_BYTES,
});

registerSocketHandlers(io);
gameState.startJanitor();

server.listen(config.PORT, () => {
  const urls = [`http://localhost:${config.PORT}`, ...lanUrls()];
  console.log('');
  console.log('  Quiz server running:');
  urls.forEach((url) => console.log(`    ${url}`));
  if (!config.PUBLIC_BASE_URL) {
    console.log('');
    console.log('  Playing on phones? Start with PUBLIC_BASE_URL set to a LAN address');
    console.log('  above so the QR code points somewhere phones can reach, e.g.');
    console.log(`    PUBLIC_BASE_URL=${urls[1] || 'http://192.168.1.42:3000'} npm start`);
  }
  console.log('');
});

/** Close cleanly so nodemon/--watch restarts don't leave the port bound. */
function shutdown(signal) {
  console.log(`\n[server] ${signal} received, shutting down`);
  io.close();
  server.close(() => process.exit(0));
  // Don't hang forever on a stuck connection.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server, io };

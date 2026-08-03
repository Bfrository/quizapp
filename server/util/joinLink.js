/**
 * server/util/joinLink.js
 * -----------------------------------------------------------------------------
 * Builds the join URL for a room and renders it as a QR code.
 *
 * The URL carries the room code as a query parameter (`/?room=bravepanda`) so
 * scanning the QR code drops a player straight onto the "enter your name"
 * screen with the code already filled in.
 */

const QRCode = require('qrcode');
const config = require('../config');
const os = require('os');

/**
 * Work out the origin to advertise, in priority order:
 *   1. config.PUBLIC_BASE_URL (env var) -- always wins, set this for LAN play
 *   2. the Host header of the socket handshake -- correct for same-machine play
 *   3. the first non-internal IPv4 address of this machine
 */
function resolveBaseUrl(handshake) {
  if (config.PUBLIC_BASE_URL) return config.PUBLIC_BASE_URL.replace(/\/+$/, '');

  const headers = (handshake && handshake.headers) || {};
  const host = headers['x-forwarded-host'] || headers.host;
  if (host) {
    const proto = headers['x-forwarded-proto'] || (handshake && handshake.secure ? 'https' : 'http');
    return `${proto}://${host}`;
  }

  return `http://${firstLanAddress() || 'localhost'}:${config.PORT}`;
}

/** @returns {string|null} this machine's first LAN IPv4 address. */
function firstLanAddress() {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const net of interfaces || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return null;
}

/** @returns {string[]} every LAN URL this server should be reachable at. */
function lanUrls() {
  const urls = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const net of interfaces || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${config.PORT}`);
      }
    }
  }
  return urls;
}

/**
 * @param {string} roomCode normalized room code
 * @param {object} handshake socket.handshake, used to guess the origin
 * @returns {Promise<{joinUrl: string, qrDataUrl: string|null}>}
 *   qrDataUrl is null if QR rendering failed -- the room code still works, so a
 *   broken QR code must never block hosting a quiz.
 */
async function buildJoinLink(roomCode, handshake) {
  const joinUrl = `${resolveBaseUrl(handshake)}/?room=${encodeURIComponent(roomCode)}`;
  let qrDataUrl = null;
  try {
    qrDataUrl = await QRCode.toDataURL(joinUrl, {
      width: 320,
      margin: 1,
      errorCorrectionLevel: 'M',
    });
  } catch (err) {
    console.error('[joinLink] QR generation failed:', err);
  }
  return { joinUrl, qrDataUrl };
}

module.exports = { buildJoinLink, resolveBaseUrl, lanUrls };

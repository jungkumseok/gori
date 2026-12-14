'use strict';

const net = require('node:net');

// PROXY protocol, as sent by nginx (`proxy_protocol on;` in a stream server), HAProxy and others:
// the proxy writes the original client's address in front of the connection's own bytes.
// https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt
const V1_PREFIX = Buffer.from('PROXY ');
const V1_MAX_LENGTH = 107; // including the final CRLF
const V2_SIGNATURE = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');
const TLS_HANDSHAKE = 0x16;

class ProxyProtocolError extends Error {}

/**
 * Parses a PROXY protocol header, version 1 or 2, at the start of `buf`.
 * Returns null when more bytes are needed, otherwise `{ source, length }`: `source` is the original
 * client's `{ address, port }`, or null when the header carries none (v1 UNKNOWN, v2 LOCAL, or a
 * non-IP address family); `length` is the size of the header. Throws ProxyProtocolError when `buf`
 * doesn't start with a valid header.
 */
function parseProxyHeader(buf) {
  if (buf.length === 0) return null;
  if (buf[0] === V2_SIGNATURE[0]) return parseV2(buf);
  if (buf[0] === V1_PREFIX[0]) return parseV1(buf);
  if (buf[0] === TLS_HANDSHAKE) throw new ProxyProtocolError('expected a PROXY protocol header, got a TLS handshake');
  throw new ProxyProtocolError('expected a PROXY protocol header');
}

function parseV1(buf) {
  const prefix = buf.subarray(0, V1_PREFIX.length);
  if (!prefix.equals(V1_PREFIX.subarray(0, prefix.length))) throw new ProxyProtocolError('expected a PROXY protocol header');
  const end = buf.subarray(0, V1_MAX_LENGTH).indexOf('\r\n');
  if (end === -1) {
    if (buf.length >= V1_MAX_LENGTH) throw new ProxyProtocolError('PROXY protocol header is too long');
    return null;
  }
  const length = end + 2;
  const parts = buf.subarray(0, end).toString('latin1').split(' ');
  if (parts[1] === 'UNKNOWN') return { source: null, length };
  const family = { TCP4: 4, TCP6: 6 }[parts[1]];
  if (!family || parts.length !== 6) throw new ProxyProtocolError('malformed PROXY protocol header');
  const [, , address, destination, port, destinationPort] = parts;
  if (net.isIP(address) !== family || net.isIP(destination) !== family || !isPort(port) || !isPort(destinationPort)) {
    throw new ProxyProtocolError('malformed PROXY protocol header');
  }
  return { source: { address, port: Number(port) }, length };
}

function parseV2(buf) {
  const prefix = buf.subarray(0, V2_SIGNATURE.length);
  if (!prefix.equals(V2_SIGNATURE.subarray(0, prefix.length))) throw new ProxyProtocolError('expected a PROXY protocol header');
  if (buf.length < 16) return null;
  const version = buf[12] >> 4;
  const command = buf[12] & 0x0f;
  if (version !== 2 || command > 1) throw new ProxyProtocolError('unsupported PROXY protocol version or command');
  const length = 16 + buf.readUInt16BE(14);
  if (buf.length < length) return null;
  if (command === 0) return { source: null, length }; // LOCAL: the proxy's own connection, such as a health check
  const family = buf[13] >> 4;
  const body = buf.subarray(16, length);
  if (family === 1) {
    if (body.length < 12) throw new ProxyProtocolError('malformed PROXY protocol header');
    return { source: { address: [...body.subarray(0, 4)].join('.'), port: body.readUInt16BE(8) }, length };
  }
  if (family === 2) {
    if (body.length < 36) throw new ProxyProtocolError('malformed PROXY protocol header');
    const groups = [];
    for (let i = 0; i < 16; i += 2) groups.push(body.readUInt16BE(i).toString(16));
    const address = new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1); // shortest form
    return { source: { address, port: body.readUInt16BE(32) }, length };
  }
  return { source: null, length }; // UNSPEC or a Unix socket: no IP address to report
}

function isPort(text) {
  return /^\d{1,5}$/.test(text) && Number(text) <= 65535;
}

/**
 * Reads the PROXY protocol header from the start of a socket. Resolves with its `source` (see
 * parseProxyHeader); the bytes after the header are put back, paused, for whoever reads the socket
 * next. Rejects if the header is invalid, or doesn't arrive within `timeout` ms.
 */
function readProxyHeader(socket, timeout) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const finish = (err, result) => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onEnd);
      if (err) return reject(err);
      socket.pause();
      if (buf.length > result.length) socket.unshift(buf.subarray(result.length));
      resolve(result.source);
    };
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let result;
      try {
        result = parseProxyHeader(buf);
      } catch (err) {
        return finish(err);
      }
      if (result) finish(null, result);
    };
    const onEnd = () => finish(new ProxyProtocolError('connection closed before the PROXY protocol header'));
    const onError = (err) => finish(err);
    const timer = setTimeout(() => finish(new ProxyProtocolError('no PROXY protocol header within the time limit')), timeout);
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('close', onEnd);
    socket.on('error', onError);
  });
}

module.exports = { parseProxyHeader, readProxyHeader, ProxyProtocolError };

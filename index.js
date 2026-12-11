const net = require('net');
const canboat = require('@canboat/canboatjs');

module.exports = function (app) {
  const plugin = {};
  plugin.id = 'signalk-n2k-tcp-server';
  plugin.name = 'NMEA 2000 TCP Server (YDWG / Actisense)';
  plugin.description = 'Streams NMEA 2000 PGNs in Yacht Devices YDWG-02 or Actisense ASCII format to multiple TCP clients';

  let server = null;
  const clients = new Set();
  let onN2kHandler = null;

  function buildCanId(prio, pgn, src, dst) {
    const p = (prio & 0x07) << 26;
    const pf = (pgn >> 8) & 0xff;
    let id = p | ((pgn & 0x3ffff) << 8) | (src & 0xff);
    if (pf < 240) {
      id = (id & ~0xff00) | ((dst & 0xff) << 8);
    }
    return id >>> 0;
  }

  function formatUtcTimestamp() {
    const now = new Date();
    const hh = String(now.getUTCHours()).padStart(2, '0');
    const mm = String(now.getUTCMinutes()).padStart(2, '0');
    const ss = String(now.getUTCSeconds()).padStart(2, '0');
    const ms = String(now.getUTCMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  function formatYdwgFromActisense(actisenseStr) {
    const parts = actisenseStr.trim().split(',');
    if (parts.length < 7) return null;

    const prio = parseInt(parts[1], 10);
    const pgn = parseInt(parts[2], 10);
    const src = parseInt(parts[3], 10);
    const dst = parseInt(parts[4], 10);
    const bytes = parts.slice(6).map((b) => parseInt(b, 16));
    const ts = formatUtcTimestamp();

    const canId = buildCanId(prio, pgn, src, dst)
      .toString(16)
      .toUpperCase()
      .padStart(8, '0');

    if (bytes.length <= 8) {
      const hex = bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      return `${ts} R ${canId} ${hex}\r\n`;
    }

    const lines = [];
    let seq = 0;
    let offset = 0;
    while (offset < bytes.length) {
      const frame = new Array(8).fill(0xff);
      if (seq === 0) {
        frame[0] = seq & 0x1f;
        frame[1] = bytes.length;
        for (let i = 0; i < 6 && offset < bytes.length; i++) {
          frame[2 + i] = bytes[offset++];
        }
      } else {
        frame[0] = seq & 0x1f;
        for (let i = 0; i < 7 && offset < bytes.length; i++) {
          frame[1 + i] = bytes[offset++];
        }
      }
      const hex = frame.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      lines.push(`${ts} R ${canId} ${hex}\r\n`);
      seq++;
    }
    return lines.join('');
  }

  function encodeMessage(msg, format) {
    if (format === 'actisense') {
      const line = canboat.pgnToActisenseSerialFormat(msg);
      return line ? `${line.trim()}\r\n` : null;
    }

    if (typeof canboat.pgnToYdgwRawFormat === 'function') {
      const ydwgLines = canboat.pgnToYdgwRawFormat(msg);
      const list = Array.isArray(ydwgLines) ? ydwgLines : [ydwgLines];
      const ts = formatUtcTimestamp();
      return list
        .filter(Boolean)
        .map((line) => `${ts} R ${line.trim().toUpperCase()}\r\n`)
        .join('');
    }

    const actisense = canboat.pgnToActisenseSerialFormat(msg);
    return actisense ? formatYdwgFromActisense(actisense) : null;
  }

  function broadcast(payload) {
    if (!payload || clients.size === 0) return;
    for (const sock of clients) {
      if (!sock.destroyed && sock.writable) {
        sock.write(payload);
      }
    }
  }

  function updateStatus(port, format) {
    if (typeof app.setPluginStatus === 'function') {
      app.setPluginStatus(`Listening on TCP port ${port} (${format.toUpperCase()}) - ${clients.size} client(s)`);
    }
  }

  plugin.start = function (options = {}) {
    const port = options.port || 2000;
    const format = options.format || 'ydwg';

    server = net.createServer((socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10000);
      clients.add(socket);
      updateStatus(port, format);

      const cleanup = () => {
        clients.delete(socket);
        updateStatus(port, format);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    });

    server.on('error', (err) => {
      const msg = `TCP server error on port ${port}: ${err.message}`;
      if (typeof app.setPluginError === 'function') {
        app.setPluginError(msg);
      } else if (typeof app.error === 'function') {
        app.error(msg);
      }
    });

    server.listen(port, '0.0.0.0', () => {
      app.debug(`N2K TCP server (${format}) listening on port ${port}`);
      updateStatus(port, format);
    });

    onN2kHandler = (msg) => {
      if (clients.size === 0 || !msg || !msg.pgn) return;
      try {
        broadcast(encodeMessage(msg, format));
      } catch (err) {
        app.debug(`Encode error for PGN ${msg.pgn}: ${err.message}`);
      }
    };

    app.on('N2KAnalyzerOut', onN2kHandler);
    if (options.includeOutbound !== false) {
      app.on('nmea2000JsonOut', onN2kHandler);
    }
  };

  plugin.stop = function () {
    if (onN2kHandler) {
      app.removeListener('N2KAnalyzerOut', onN2kHandler);
      app.removeListener('nmea2000JsonOut', onN2kHandler);
      onN2kHandler = null;
    }
    for (const sock of clients) {
      sock.destroy();
    }
    clients.clear();
    if (server) {
      server.close();
      server = null;
    }
    if (typeof app.setPluginStatus === 'function') {
      app.setPluginStatus('Stopped');
    }
  };

  plugin.schema = {
    type: 'object',
    properties: {
      port: {
        type: 'number',
        title: 'TCP Server Port',
        default: 2000
      },
      format: {
        type: 'string',
        title: 'Output Protocol Format',
        enum: ['ydwg', 'actisense'],
        enumNames: [
          'Yacht Devices YDWG-02 RAW (HH:MM:SS.mmm R CANID BYTES)',
          'Actisense NGT-1 ASCII (Timestamp,Prio,PGN,Src,Dst,Len,Bytes)'
        ],
        default: 'ydwg'
      },
      includeOutbound: {
        type: 'boolean',
        title: 'Also include outbound sk-to-nmea2000 PGNs',
        default: true
      }
    }
  };

  return plugin;
};


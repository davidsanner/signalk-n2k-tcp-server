const assert = require('assert');
const net = require('net');
const EventEmitter = require('events');
const createPlugin = require('../index');

const sampleHeadingPgn = {
  canId: 166793855,
  prio: 2,
  src: 127,
  pgn: 127250,
  dst: 255,
  fields: {
    sid: 0,
    heading: 2.6669,
    variation: 0.2176,
    reference: 'Magnetic'
  },
  description: 'Vessel Heading',
  id: 'vesselHeading',
  timestamp: '2026-12-11T20:19:43.372Z'
};

function createMockApp(reject) {
  const app = new EventEmitter();
  app.debug = () => {};
  app.setPluginStatus = () => {};
  app.setPluginError = (err) => reject(new Error(err));
  app.error = (err) => reject(new Error(err));
  return app;
}

function testDefaultActivation() {
  return new Promise((resolve, reject) => {
    const app = new EventEmitter();
    app.debug = () => {};
    app.setPluginStatus = () => {};

    let plugin = null;
    app.setPluginError = (err) => {
      if (String(err).includes('EADDRINUSE')) {
        if (plugin) plugin.stop();
        resolve('skipped bind (port 2000 already in use on host)');
        return;
      }
      reject(new Error(err));
    };
    app.error = app.setPluginError;

    plugin = createPlugin(app);

    assert.strictEqual(typeof plugin.id, 'string');
    assert.strictEqual(typeof plugin.name, 'string');
    assert.strictEqual(typeof plugin.start, 'function');
    assert.strictEqual(typeof plugin.stop, 'function');
    assert.strictEqual(typeof plugin.schema, 'object');

    // Call start() with undefined options (tests schema defaults)
    plugin.start();

    setTimeout(() => {
      plugin.stop();
      resolve('bound default port 2000');
    }, 50);
  });
}

function runFormatTest(format, testPort) {
  return new Promise((resolve, reject) => {
    const app = createMockApp(reject);
    const plugin = createPlugin(app);
    plugin.start({ port: testPort, format, includeOutbound: true });

    const client = net.createConnection({ port: testPort, host: '127.0.0.1' }, () => {
      setTimeout(() => {
        app.emit('N2KAnalyzerOut', sampleHeadingPgn);
      }, 30);
    });

    client.setTimeout(2000);
    client.on('timeout', () => {
      client.destroy();
      plugin.stop();
      reject(new Error(`Timeout waiting for ${format} TCP frame`));
    });

    client.on('data', (chunk) => {
      const line = chunk.toString('utf8').trim();
      client.destroy();
      plugin.stop();

      if (format === 'ydwg') {
        assert.match(
          line,
          /^\d{2}:\d{2}:\d{2}\.\d{3} R 09F1127F ([0-9A-F]{2} ){7}[0-9A-F]{2}$/,
          `Unexpected YDWG line: ${line}`
        );
      } else if (format === 'actisense') {
        assert.match(
          line,
          /^\d{4}-\d{2}-\d{2}T.*?,2,127250,127,255,8,([0-9a-fA-F]{2},){7}[0-9a-fA-F]{2}$/,
          `Unexpected Actisense line: ${line}`
        );
      }
      resolve(line);
    });

    client.on('error', (err) => {
      plugin.stop();
      reject(err);
    });
  });
}

(async () => {
  try {
    const defaultResult = await testDefaultActivation();
    console.log(`PASS [Defaults]:  ${defaultResult}`);

    const ydwgLine = await runFormatTest('ydwg', 12001);
    console.log('PASS [YDWG-02]:  ', ydwgLine);

    const actisenseLine = await runFormatTest('actisense', 12002);
    console.log('PASS [Actisense]:', actisenseLine);

    console.log('All tests passed.');
    process.exit(0);
  } catch (err) {
    console.error('TEST FAILED:', err);
    process.exit(1);
  }
})();


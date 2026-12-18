'use strict';

const fs = require('fs');
const path = require('path');

const [, , extractDir, bridgePath, debugPort] = process.argv;
if (!extractDir || !bridgePath) {
  console.error('Usage: node patch-files.js <extracted-app-dir> <bridge-js-path> [debug-port]');
  process.exit(1);
}

const lsDefaultsPath = path.join(extractDir, 'dist', 'lsDefaults.js');
const mainPath = path.join(extractDir, 'dist', 'main.js');

const API_PORT = 8765;
const CLOUD_PORT = 8766;

let ls = fs.readFileSync(lsDefaultsPath, 'utf8');
ls = ls.replace(
  /exports\.LS_API_SERVER_URL = '[^']*';/,
  `exports.LS_API_SERVER_URL = 'http://127.0.0.1:${API_PORT}';`
);
ls = ls.replace(
  /exports\.LS_CLOUD_CODE_ENDPOINT = '[^']*';/,
  `exports.LS_CLOUD_CODE_ENDPOINT = 'http://127.0.0.1:${CLOUD_PORT}';`
);
if (!ls.includes(`http://127.0.0.1:${API_PORT}`) || !ls.includes(`http://127.0.0.1:${CLOUD_PORT}`)) {
  throw new Error('Could not patch dist/lsDefaults.js: expected exports.LS_API_SERVER_URL / LS_CLOUD_CODE_ENDPOINT were not found.');
}
fs.writeFileSync(lsDefaultsPath, ls);

let main = fs.readFileSync(mainPath, 'utf8').replace(/^\uFEFF/, '');
for (let i = 0; i < 4; i++) {
  const before = main;
  main = main.replace(/\/\* AGY_BRIDGE_AUTOSTART_START \*\/[\s\S]*?\/\* AGY_BRIDGE_AUTOSTART_END \*\/\r?\n?/g, '');
  main = main.replace(/^try \{ require\("electron"\)\.app\.commandLine\.appendSwitch\("remote-debugging-port", "\d+"\); \} catch \(e\) \{\}\r?\n/gm, '');
  main = main.replace(/^try \{\r?\n  const __agyBridge =[\s\S]*?\r?\n\} catch \(e\) \{\}\r?\n/gm, '');
  main = main.replace(/^\uFEFF/, '');
  if (main === before) break;
}

const debugLine = debugPort && debugPort !== '0'
  ? `try { require("electron").app.commandLine.appendSwitch("remote-debugging-port", ${JSON.stringify(String(debugPort))}); } catch (e) {}\n`
  : '';

const block = [
  '/* AGY_BRIDGE_AUTOSTART_START */',
  'try {',
  `  const __agyBridge = ${JSON.stringify(bridgePath)};`,
  '  if (require("fs").existsSync(__agyBridge)) {',
  `    const __agyReq = require("http").get({ host: "127.0.0.1", port: ${CLOUD_PORT}, path: "/_bridge/health", timeout: 700 }, (r) => { r.resume(); });`,
  '    __agyReq.on("error", () => {',
  '      try {',
  '        const c = require("child_process").spawn(process.execPath, [__agyBridge], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: "1" }), detached: true, stdio: "ignore", windowsHide: true });',
  '        c.unref();',
  '      } catch (e) {}',
  '    });',
  '    __agyReq.on("timeout", () => { try { __agyReq.destroy(); } catch (e) {} });',
  '  }',
  '} catch (e) {}',
  '/* AGY_BRIDGE_AUTOSTART_END */',
  '',
].join('\n');

fs.writeFileSync(mainPath, debugLine + block + main);
console.log('Patched lsDefaults.js and main.js');

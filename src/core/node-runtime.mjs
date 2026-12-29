import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const windowsRuntime = pkg.windowsRuntime;

// nodejs/node#62561 backported libuv#5107. The libuv version alone does
// not indicate whether the Windows TCP fix was included in the Node build.
export function hasWindowsTcpFix(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]);
  return (major === 24 && minor >= 16) || (major === 26 && minor >= 1) || major > 26;
}

export function findPinnedNode(pluginDir) {
  const folder = 'node-v' + windowsRuntime.version + '-win-x64';
  const candidates = [
    join(pluginDir, folder, 'node.exe'),
    fileURLToPath(new URL('../../../runtime/node.exe', import.meta.url)),
    fileURLToPath(new URL('../../dist/.node-cache/' + folder + '/node.exe', import.meta.url))
  ];
  for (const path of candidates) {
    try {
      if (createHash('sha256').update(readFileSync(path)).digest('hex') === windowsRuntime.sha256) return path;
    } catch { /* Not installed or unreadable. */ }
  }
  return null;
}

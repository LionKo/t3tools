import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hasWindowsTcpFix, windowsRuntime } from '../src/core/node-runtime.mjs';

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const [build, publish] = workflow.split('\n  publish:\n');

test('Windows runtime checks agree across installer, CLI and release pins', t => {
  const versions = ['22.16.0', '22.24.0', '23.11.1', '24.15.0', 'v24.16.0', '24.24.0', '25.9.0', '26.0.0', '26.1.0', '27.0.0', 'unknown'];
  const expected = [false, false, false, false, true, true, false, false, true, true, false];
  assert.deepEqual(versions.map(hasWindowsTcpFix), expected);
  assert.ok(hasWindowsTcpFix(windowsRuntime.version));
  assert.ok(build.includes("NODE_VERSION: '" + windowsRuntime.version + "'"));
  assert.ok(build.includes('NODE_EXE_SHA256: ' + windowsRuntime.sha256));
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const result = spawnSync(shell, ['-NoProfile', '-Command',
    ". ./scripts/node-runtime.ps1; $env:VERSIONS.Split(',') | ForEach-Object {Test-T3NodeVersion $_}"], {
    cwd: new URL('../', import.meta.url), windowsHide: true, encoding: 'utf8',
    env: { ...process.env, VERSIONS: versions.join(',') }
  });
  if (result.error?.code === 'ENOENT') return t.skip('PowerShell unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(v => v === 'True'), expected);
});

test('release workflow reuses the pinned runtime and the successful build on publish retries', () => {
  assert.match(build, /node-version: \$\{\{ env.NODE_VERSION \}\}/);
  assert.match(build, /-NodeExePath "\$nodeExe"/);
  assert.match(build, /node --test .*tests\/\*\.test\.mjs/);
  assert.match(build, /artifact_id: \$\{\{ steps.upload.outputs.artifact-id \}\}/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /artifact-ids: \$\{\{ needs.build.outputs.artifact_id \}\}/);
  assert.doesNotMatch(publish, /build-release\.ps1|node --test|actions\/checkout/);
});

// Exercise the exact inline PowerShell with an offline stand-in for the GitHub CLI.
function runStep(dir, name, env, prelude = '') {
  const step = publish.split('      - name: ').find(s => s.startsWith(name));
  const code = step.split('        run: |\n')[1].replace(/^          /gm, '');
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'\n" + prelude + code], {
    cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '', GH_REPO: 'test/offline', ...env }
  });
  if (result.error) throw result.error;
  return result;
}

test('release workflow checks all downloaded files and resumes a partially uploaded draft', t => {
  if (spawnSync('pwsh', ['-Version'], {windowsHide:true}).error?.code === 'ENOENT') {
    return t.skip('PowerShell 7 is required for the release job simulation');
  }
  const dir = mkdtempSync(join(tmpdir(), 't3-release-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const out = join(dir, 'dist', 'release');
  mkdirSync(out, {recursive:true});
  const names = ['T3Tools-Setup-v1.2.3-win-x64.exe', 'T3Tools-v1.2.3-win-x64-portable.zip',
    'T3Tools-v1.2.3-app.zip', 'latest.json', 'SHA256SUMS.txt'];
  const hashes = {};
  for (const name of names) {
    const content = name === 'latest.json' ? '{"notes":"test"}' : name;
    writeFileSync(join(out, name), content);
    hashes[name] = createHash('sha256').update(content).digest('hex');
  }
  const env = {RELEASE_HASHES:JSON.stringify(hashes), RELEASE_TAG:'v1.2.3', RELEASE_VERSION:'1.2.3',
    TAG_EXISTS:'true', BUILD_SHA:'abc123', IS_PRERELEASE:'false'};
  const verify = () => runStep(dir, 'Verify downloaded files', env);
  const ok = verify();
  assert.equal(ok.status, 0, ok.stderr);
  const stub = `
    $script:files = @(Get-ChildItem dist/release -File | ForEach-Object {
      @{name=$_.Name; size=$_.Length; state='uploaded'; digest='sha256:'+(Get-FileHash $_.FullName).Hash}
    })
    $script:pending = 'latest.json'
    function Invoke-OfflineGitHub {
      $global:LASTEXITCODE = 0
      if ($args[0] -eq 'api') {
        if ($args[1] -like '*/commits/*') { return 'abc123' }
        return '[{"ref":"refs/tags/v1.2.3"}]'
      }
      switch ($args[1]) {
        'view' { return (@{isDraft=$true; assets=@($script:files | Where-Object name -ne $script:pending)} | ConvertTo-Json -Depth 4) }
        'upload' {
          if ($args[3] -ne "dist/release/$script:pending") { throw 'Unexpected upload' }
          $script:pending = ''
          Write-Host 'Uploaded remaining file'
        }
        'edit' {
          if ($script:pending -or $args[3] -ne '--draft=false') { throw 'Premature publication' }
          Write-Host 'Published draft'
        }
        default { throw 'Unexpected release command' }
      }
    }
    Set-Alias -Name gh -Value Invoke-OfflineGitHub -Force
  `;
  const retry = runStep(dir, 'Publish GitHub Release', env, stub);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Uploaded remaining file[\s\S]*Published draft/);
  const moved = runStep(dir, 'Publish GitHub Release', {...env, BUILD_SHA:'different'}, stub);
  assert.match(moved.stderr, /no longer matches the build/);
  assert.doesNotMatch(moved.stdout, /Uploaded remaining file|Published draft/);
  writeFileSync(join(out, 'latest.json'), '{"notes":"oops"}');
  assert.match(verify().stderr, /Downloaded release file differs from build/);
});

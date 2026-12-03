import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { VERIFIED_BETA_ENGINES, engineFingerprint } from '../../apps/service/src/mmo/fingerprints.js';

/** The Dockerfile recipe: sha256 over `sha256sum` lines of every compiled engine module, C-sorted. */
function compiledEngineArtifact(): string {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const n of readdirSync(rel)) {
      const r = `${rel}/${n}`;
      if (statSync(r).isDirectory()) walk(r); else if (n.endsWith('.js')) files.push(r);
    }
  };
  walk('packages/fusion/dist'); walk('packages/contracts/dist');
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const lines = files.map(f => `${createHash('sha256').update(readFileSync(f)).digest('hex')}  ${f}
`).join('');
  return createHash('sha256').update(lines).digest('hex');
}

const KNOWN_BYTES = 'd762fef75c1f348ef519cef0b81f28fed42da6189f8005534e16707d1f3221fb';
const OLD_CHECKPOINT_ENGINE = 'ef42e0e3b2405da1fa149d181c8e4496ba436c85';
let directory: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (directory) {
    await unlink(join(directory, 'engine.sha256'));
    await rmdir(directory);
  }
  directory = undefined;
});

async function packagedBeta(digest: string) {
  directory = await mkdtemp(join(tmpdir(), 'comrade-engine-test-'));
  const manifest = join(directory, 'engine.sha256');
  await writeFile(manifest, digest + '\n');
  vi.stubEnv('COMRADE_CHANNEL', 'beta');
  vi.stubEnv('COMRADE_ENGINE_ARTIFACT_PATH', manifest);
  vi.stubEnv('COMRADE_ENGINE_SHA', undefined);
  return manifest;
}

describe('packaged beta engine fingerprint', () => {
  it('retains the verified legacy identity across app-only deployments', async () => {
    await packagedBeta(KNOWN_BYTES);
    vi.stubEnv('COMRADE_COMMIT', '18f6b2a19794a31979e9640364a0dc3ee41c5dfd');
    expect(engineFingerprint()).toBe(OLD_CHECKPOINT_ENGINE);
    vi.stubEnv('COMRADE_COMMIT', 'a'.repeat(40));
    expect(engineFingerprint()).toBe(OLD_CHECKPOINT_ENGINE);
  });

  it('pins a different compiled engine to its own artifact digest', async () => {
    const other = 'a'.repeat(64);
    const manifest = await packagedBeta(other);
    expect(engineFingerprint()).toBe(other);
    await writeFile(manifest, 'invalid');
    expect(() => engineFingerprint()).toThrow('Invalid beta engine artifact fingerprint');
  });

  it('preserves the existing engine override and release identity on production', async () => {
    await packagedBeta(KNOWN_BYTES);
    vi.stubEnv('COMRADE_CHANNEL', 'production');
    vi.stubEnv('COMRADE_COMMIT', 'f'.repeat(40));
    expect(engineFingerprint()).toBe('f'.repeat(40));
    vi.stubEnv('COMRADE_ENGINE_SHA', 'e'.repeat(40));
    expect(engineFingerprint()).toBe('e'.repeat(40));
  });

  it('maps the verified F3D engine artifact to the existing checkpoint engine', async () => {
    await packagedBeta('e4434782059c61997720cb649b47b52eb6595e9d34a19648403aad4a4330d55c');
    expect(engineFingerprint()).toBe(OLD_CHECKPOINT_ENGINE);
  });

  it('the compiled engine in this checkout is a declared, verified beta artifact', () => {
    // An engine change must come with cross-engine replay evidence and a new
    // VERIFIED_BETA_ENGINES entry; otherwise live regions would refuse to start.
    const digest = compiledEngineArtifact();
    expect(VERIFIED_BETA_ENGINES.map(v => v.artifact)).toContain(digest);
  });
});

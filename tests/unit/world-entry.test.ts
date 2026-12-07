// PW19: the site shows a persistent-world entry only where the world runs.
// /health reports `world` from the world database configuration, so beta
// shows the link and production (no world database) never does.
import { afterEach, describe, expect, it } from 'vitest';
import { configSummary } from '../../apps/service/src/config';

describe('persistent world entry flag', () => {
  const saved = process.env.MMO_DATABASE_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.MMO_DATABASE_URL;
    else process.env.MMO_DATABASE_URL = saved;
  });

  it('is off without a world database', () => {
    delete process.env.MMO_DATABASE_URL;
    expect(configSummary().world).toBe(false);
    process.env.MMO_DATABASE_URL = '   ';
    expect(configSummary().world).toBe(false);
  });

  it('is on when the world database is configured', () => {
    process.env.MMO_DATABASE_URL = 'postgres://user@host/db';
    expect(configSummary().world).toBe(true);
  });
});

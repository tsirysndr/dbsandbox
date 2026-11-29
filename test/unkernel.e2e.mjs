import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import mysql from 'mysql2/promise';

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const databases = ['postgres', 'mariadb'];
const selected = process.env.DBSANDBOX_E2E_DATABASE;
if (selected && !databases.includes(selected)) {
  throw new Error(`Unsupported unkernel test database: ${selected}`);
}

for (const database of selected ? [selected] : databases) {
  test(`unkernel ${database} serves SQL and retains data after restart`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dbsandbox-unkernel-'));
    const run = async (...args) => {
      const child = Bun.spawn(
        [process.execPath, 'bin/dbsandbox.js', database, ...args],
        {
          env: {
            ...process.env,
            XDG_DATA_HOME: home,
            BSDKRUN_BIN: '/missing/bsdkrun',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code) throw Error(stderr);
      return stdout.trim();
    };
    async function query(url, sql) {
      if (database === 'postgres') {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
          return (await client.query(sql)).rows;
        } finally {
          await client.end();
        }
      }
      const client = await mysql.createConnection(url);
      try {
        return (await client.query(sql))[0];
      } finally {
        await client.end();
      }
    }
    try {
      const port = String(await availablePort());
      const urls = await Promise.all([
        run('start', '--port', port),
        run('start', '--port', port),
      ]);
      expect(urls[0]).toBe(urls[1]);
      expect(await run('status')).toBe('running');
      await query(urls[0], 'CREATE TABLE persist_check (v INTEGER)');
      await query(urls[0], 'INSERT INTO persist_check VALUES (42)');
      expect(await run('branch')).toBe('* main');
      expect(await run('branch', 'feature')).toBe('feature');
      expect(await run('checkout', 'feature')).toBe('feature');
      expect(await query(urls[0], 'SELECT v FROM persist_check')).toEqual([
        { v: 42 },
      ]);
      await query(urls[0], 'UPDATE persist_check SET v = 73');
      await expect(run('branch', '-d', 'feature')).rejects.toThrow('active');
      expect(await run('stop')).toBe('stopped');
      expect(await run('status')).toBe('stopped');
      expect(await run('start')).toBe(urls[0]);
      expect(await run('branch')).toContain('* feature');
      expect(await query(urls[0], 'SELECT v FROM persist_check')).toEqual([
        { v: 73 },
      ]);
      expect(await run('checkout', 'main')).toBe('main');
      expect(await run('branch', '-d', 'feature')).toBe('feature');
      expect(await run('branch')).toBe('* main');
      expect(
        await query(await run('url'), 'SELECT v FROM persist_check'),
      ).toEqual([{ v: 42 }]);
      expect(await run('logs')).toContain('Alpine');
    } finally {
      await run('stop');
      rmSync(home, { recursive: true, force: true });
    }
  }, 600000);
}

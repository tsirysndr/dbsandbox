import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  ftruncateSync,
  readFileSync,
  readdirSync,
  renameSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { async } from '../Bsdkrun.Internal/foreign.js';

const postgres = `
command -v pg_ctl >/dev/null || apk add postgresql18
mkdir -p /run/postgresql
chown postgres:postgres /run/postgresql "$PWD"
if [ ! -s pg/PG_VERSION ]; then
  rm -rf pg.new
  cp /control/password /run/postgresql/init-password
  chown postgres:postgres /run/postgresql/init-password
  chmod 600 /run/postgresql/init-password
  su postgres -c 'initdb -D pg.new --auth-local=trust --auth-host=scram-sha-256 --pwfile=/run/postgresql/init-password'
  rm /run/postgresql/init-password
  mv pg.new pg
fi
su postgres -c 'pg_ctl -D pg -w start'
shutdown_db() { su postgres -c 'pg_ctl -D pg -m fast -w stop'; }
server=$(head -n 1 pg/postmaster.pid)
su postgres -c 'pg_isready -q -h 127.0.0.1'
`;

const mariadb = `
command -v mariadbd >/dev/null || apk add mariadb mariadb-client
mkdir -p /run/mysqld
chown mysql:mysql /run/mysqld "$PWD"
if [ ! -d mysql/mysql ]; then
  rm -rf mysql.new
  mariadb-install-db --user=mysql --datadir="$PWD/mysql.new" --skip-test-db
  mv mysql.new mysql
fi
password=$(cat /control/password)
cat > /run/mysqld/init.sql <<SQL
CREATE DATABASE IF NOT EXISTS mariadb;
CREATE USER IF NOT EXISTS 'dbsandbox'@'127.0.0.1' IDENTIFIED BY '$password';
GRANT ALL ON mariadb.* TO 'dbsandbox'@'127.0.0.1';
SQL
chown mysql:mysql /run/mysqld/init.sql
chmod 600 /run/mysqld/init.sql
mariadbd --user=mysql --datadir="$PWD/mysql" --bind-address=127.0.0.1 --skip-networking=0 --skip-name-resolve --init-file=/run/mysqld/init.sql &
server=$!
shutdown_db() { kill -TERM "$server"; wait "$server"; }
healthy() { MYSQL_PWD="$password" mariadb --protocol=tcp -h 127.0.0.1 -u dbsandbox mariadb -e "SELECT 1" >/dev/null 2>&1; }
for i in $(seq 60); do healthy && break; kill -0 "$server" || exit 1; sleep 1; done
healthy
`;

// wda is Alpine, wdb is our private raw pool disk and wdc is the Alpine overlay.
const setupPool = `
pool=dbsandbox
root=/srv/dbsandbox
active=main
if [ -c /dev/zfs ]; then
  command -v zpool >/dev/null || apk add zfs
  if ! zpool import -f -d /dev/wdb "$pool"; then
    [ -f /control/new-pool ] || { echo "Cannot import the existing dbsandbox pool"; exit 1; }
    zpool create -m none "$pool" /dev/wdb
  fi
  rm -f /control/new-pool
  mkdir -p "$root"
  chmod 755 "$root"
  if ! zfs list -H "$pool/main" >/dev/null 2>&1; then
    # Publish main only after a complete copy from a pre-ZFS installation.
    if zfs list -H "$pool/__dbsandbox-import" >/dev/null 2>&1; then zfs destroy "$pool/__dbsandbox-import"; fi
    zfs create -o mountpoint="$root/main" "$pool/__dbsandbox-import"
    if [ -d /var/lib/dbsandbox ]; then cp -a /var/lib/dbsandbox/. "$root/main/"; fi
    zfs rename "$pool/__dbsandbox-import" "$pool/main"
  fi
  selected=$(zfs get -H -o value dbsandbox:active "$pool")
  [ "$selected" = "-" ] || active=$selected
  touch /control/zfs
else
  [ -f /control/new-pool ] || { echo "The existing pool requires a kernel built with KW_ZFS=1"; exit 1; }
  mkdir -p /var/lib/dbsandbox
fi
`;

function guestScript(database) {
  return `set -eu
umask 077
mountpoint -q /data || { echo "Persistent data disk is missing"; exit 1; }
${setupPool}
start_db() {
  if [ -f /control/zfs ]; then
    cd "$root/$active"
    mountpoint -q "$PWD" || { echo "Database dataset is not mounted"; exit 1; }
  else cd /var/lib/dbsandbox; fi
  ${database === 'postgres' ? postgres : mariadb}
}
start_db
touch /control/ready
while [ ! -f /control/stop ]; do
  sleep 1
  kill -0 "$server" || exit 1
  for request in /control/request-*; do
    [ -f "$request" ] || continue
    id=\${request##*/request-}
    read -r action target < "$request"
    reply=/control/reply-$id
    case "$action" in
      list)
        zfs list -H -d 1 -o name "$pool" | while read -r ds; do
          [ "$ds" != "$pool" ] || continue
          name=\${ds#*/}
          if [ "$name" = "$active" ]; then echo "* $name"; else echo "  $name"; fi
        done > "$reply.tmp"
        ;;
      branch)
        if zfs list -H "$pool/$target" >/dev/null 2>&1; then
          echo "error: Branch already exists" > "$reply.tmp"
        else
          rm -f /control/ready
          shutdown_db
          snap="$pool/$active@fork-$id"
          if zfs snapshot "$snap"; then
            if zfs clone -o mountpoint="$root/$target" "$snap" "$pool/$target"; then
              echo "$target" > "$reply.tmp"
            else
              zfs destroy "$snap"
              echo "error: Could not clone snapshot" > "$reply.tmp"
            fi
          else echo "error: Could not snapshot database" > "$reply.tmp"; fi
          start_db
          touch /control/ready
        fi
        ;;
      delete)
        if [ "$target" = "$active" ] || [ "$target" = main ]; then
          echo "error: Cannot delete main or the active branch" > "$reply.tmp"
        elif origin=$(zfs get -H -o value origin "$pool/$target") && zfs destroy "$pool/$target"; then
          zfs destroy "$origin"
          echo "$target" > "$reply.tmp"
        else echo "error: Branch missing or has dependent clones" > "$reply.tmp"; fi
        ;;
      checkout)
        if ! zfs list -H "$pool/$target" >/dev/null 2>&1; then
          echo "error: Unknown branch" > "$reply.tmp"
        else
          if [ "$active" != "$target" ]; then
            rm -f /control/ready
            shutdown_db
            active=$target
            start_db
            zfs set dbsandbox:active="$active" "$pool"
            touch /control/ready
          fi
          echo "$target" > "$reply.tmp"
        fi
        ;;
    esac
    mv "$reply.tmp" "$reply"
    rm "$request"
  done
done
shutdown_db
cd /
if [ -f /control/zfs ]; then zpool export "$pool"; fi
sync
`;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function url(database, state) {
  const address = `127.0.0.1:${state.port}`;
  return database === 'postgres'
    ? `postgres://postgres:${state.password}@${address}/postgres`
    : `mysql://dbsandbox:${state.password}@${address}/mariadb`;
}

const pause = () => Bun.sleep(250);

function kernelCommand() {
  const override = process.env.DBSANDBOX_UNKERNEL;
  if (
    override &&
    statSync(override, { throwIfNoEntry: false })?.isDirectory()
  ) {
    const checkout = resolve(override);
    const cli = join(checkout, 'js', 'cli.ts');
    const kernel = join(checkout, 'vendor', 'build', 'bundle', 'unkernel.wasm');
    const bun = Bun.which('bun');
    if (!bun || !existsSync(cli) || !existsSync(kernel))
      throw Error(
        'An unkernel checkout needs Bun, js/cli.ts and a built vendor/build/bundle/unkernel.wasm',
      );
    return [bun, cli, '--kernel', kernel];
  }
  const executable = Bun.which(override || 'unkernel');
  if (!executable)
    throw Error(
      `Cannot find ${override || 'unkernel'}. Install the unkernel-assets CLI or set DBSANDBOX_UNKERNEL.`,
    );
  return [executable];
}

function launch(database, dir, control, log, saved, port) {
  const command = kernelCommand();
  const guestPort = database === 'postgres' ? 5432 : 3306;
  const hostPort = port || saved?.port || guestPort;
  const password = saved?.password || randomBytes(20).toString('hex');
  mkdirSync(control, { recursive: true, mode: 0o700 });
  const pool = join(dir, 'pool.img');
  const registered = join(control, 'pool-registered');
  if (!existsSync(pool)) {
    if (existsSync(registered))
      throw Error(`The registered ZFS disk is missing: ${pool}`);
    const staging = pool + '.tmp';
    const fd = openSync(staging, 'w', 0o600);
    try {
      ftruncateSync(fd, 4 * 1024 ** 3);
    } finally {
      closeSync(fd);
    }
    writeFileSync(join(control, 'new-pool'), '');
    renameSync(staging, pool);
  }
  writeFileSync(registered, '');
  for (const file of readdirSync(control)) {
    if (/^(request|reply)-/.test(file)) rmSync(join(control, file));
  }
  for (const flag of ['ready', 'stop', 'zfs'])
    rmSync(join(control, flag), { force: true });
  writeFileSync(join(control, 'password'), password + '\n', {
    mode: 0o600,
  });
  writeFileSync(join(control, 'boot'), guestScript(database));
  const fd = openSync(log, 'w', 0o600);
  try {
    const child = Bun.spawn(
      [
        ...command,
        '--distro',
        'alpine',
        '--user',
        'root',
        '--mem',
        '768',
        '--disk',
        pool,
        '--data',
        join(dir, 'data.img'),
        '--mount',
        control + ':/control',
        '--forward',
        hostPort + ':' + guestPort,
        '--input-delay',
        '2',
        '--input',
        'while [ ! -f /control/boot ]; do sleep 1; done; sh /control/boot; poweroff\n',
      ],
      {
        detached: true,
        stdin: 'ignore',
        stdout: fd,
        stderr: fd,
        env: { ...process.env, BUN_JSC_useWasmMemory64: '1' },
      },
    );
    child.unref();
    return { pid: child.pid, port: hostPort, password };
  } finally {
    closeSync(fd);
  }
}

export const runImpl = ({ database, action, port, branch }) =>
  async(async () => {
    const dataHome =
      process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    const dir = resolve(dataHome, 'dbsandbox', 'unkernel', database);
    if (dir.includes(':'))
      throw Error('Unkernel mount paths cannot contain a colon');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = join(dir, 'console.log');
    const control = join(dir, 'control');
    // A saved PID may belong to another process after an exit or host reboot.
    const ownsDisk = (pid) => {
      if (!alive(pid)) return false;
      const ps = spawnSync(
        Bun.which('ps') || '/bin/ps',
        ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'command='],
        { encoding: 'utf8' },
      );
      if (ps.error) throw ps.error;
      return (
        ps.status === 0 &&
        !ps.stdout.trimStart().startsWith('Z') &&
        ps.stdout.includes(join(dir, 'data.img'))
      );
    };
    const { Database } = await import('bun:sqlite');
    const db = new Database(join(dir, 'state.sqlite'));
    try {
      db.exec(
        'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS instance (id INTEGER PRIMARY KEY, pid INTEGER, port INTEGER, password TEXT)',
      );
      const get = () => db.query('SELECT * FROM instance WHERE id=1').get();
      const ready = () => existsSync(join(control, 'ready'));
      const stopping = () => existsSync(join(control, 'stop'));
      if (action === 'logs') {
        if (!existsSync(log)) throw Error('No unkernel boot log yet');
        await pipeline(createReadStream(log), process.stdout, { end: false });
        return 0;
      }
      if (action === 'status') {
        const state = get();
        console.log(
          !ownsDisk(state?.pid)
            ? 'stopped'
            : stopping()
              ? 'stopping'
              : ready()
                ? 'running'
                : 'starting',
        );
        return 0;
      }
      if (action === 'url') {
        const state = get();
        if (!state) throw Error('Start the unkernel sandbox first');
        console.log(url(database, state));
        return 0;
      }
      if (['branch', 'checkout', 'delete'].includes(action)) {
        if (action === 'delete' && !branch)
          throw Error('Specify the branch to delete');
        const id = randomBytes(12).toString('hex');
        const reply = join(control, 'reply-' + id);
        const state = db
          .transaction(() => {
            const state = get();
            if (!ownsDisk(state?.pid) || !ready() || stopping())
              throw Error('Start the database before managing branches');
            if (!existsSync(join(control, 'zfs')))
              throw Error(
                'Branches require an unkernel Linux build with KW_ZFS=1',
              );
            const request = join(control, 'request-' + id);
            const staging = join(control, 'pending-' + id);
            writeFileSync(
              staging,
              (branch ? action : 'list') + ' ' + branch + '\n',
            );
            renameSync(staging, request);
            return state;
          })
          .immediate();
        const deadline = Date.now() + 120000;
        while (
          !existsSync(reply) &&
          ownsDisk(state.pid) &&
          !stopping() &&
          Date.now() < deadline
        )
          await pause();
        if (!existsSync(reply))
          throw Error(`Branch operation did not finish. See ${log}`);
        const response = readFileSync(reply, 'utf8').trimEnd();
        rmSync(reply);
        if (response.startsWith('error: ')) throw Error(response.slice(7));
        console.log(response);
        return 0;
      }
      // Serialize registration and stop requests across simultaneous CLI invocations.
      const state = db
        .transaction(() => {
          const saved = get();
          if (action === 'stop') {
            if (ownsDisk(saved?.pid)) writeFileSync(join(control, 'stop'), '');
            return saved;
          }
          if (ownsDisk(saved?.pid)) {
            if (stopping()) throw Error('Shutdown in progress');
            if (port && port !== saved.port)
              throw Error('Stop the database before changing its port');
            return saved;
          }
          const instance = launch(database, dir, control, log, saved, port);
          db.query('INSERT OR REPLACE INTO instance VALUES (1,?,?,?)').run(
            instance.pid,
            instance.port,
            instance.password,
          );
          return get();
        })
        .immediate();
      if (action === 'stop') {
        for (let i = 0; i < 480 && ownsDisk(state?.pid); i++) await pause();
        if (ownsDisk(state?.pid))
          throw Error(`Shutdown is still pending. See ${log}`);
        console.log('stopped');
      } else {
        const deadline = Date.now() + 300000;
        while (
          ownsDisk(state.pid) &&
          !ready() &&
          !stopping() &&
          Date.now() < deadline
        )
          await pause();
        if (!ownsDisk(state.pid) || !ready() || stopping())
          throw Error(`Database did not become ready. See ${log}`);
        console.log(url(database, state));
      }
      return 0;
    } finally {
      db.close();
    }
  });

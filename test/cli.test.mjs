import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { all } from '../output/Sbx.Database.Profiles/index.js';
import { instanceName } from '../output/Sbx.Branch.Identity/index.js';
const run = (args, env={}) => spawnSync(process.execPath, ['bin/dbsandbox.js', ...args], {
  encoding:'utf8', timeout:10000, env:{...process.env,BSDKRUN_BIN:'/nonexistent/bsdkrun',BSDKRUN_NO_AUTO_INSTALL:'1',...env},
});

const vm = (args, env) => run(['--libkrun', ...args], env);

test('one CLI exposes all database profiles and version without a VM runtime', () => {
  expect(run(['--version']).stdout.trim()).toBe('dbsandbox 0.2.1');
  const help=vm(['--help']); expect(help.status,help.stderr).toBe(0);
  for (const {name} of all) expect(help.stdout).toContain(name);
  for (const alias of ['postgresql','pg','libsql']) expect(vm([alias,'--help']).status).toBe(0);
  expect(run(['unknown','start']).status).not.toBe(0);
});

test('default and explicit unkernel routes are isolated from libkrun', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbsandbox-unkernel-cli-'));
  try {
    const env = { XDG_DATA_HOME: dir, DBSANDBOX_UNKERNEL: '/missing/unkernel' };
    for (const prefix of [[], ['--unkernel'], ['unkernel']]) {
      const status = run([...prefix, 'postgres', 'status'], env);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout.trim()).toBe('stopped');
      const missing = run([...prefix, 'postgres', 'start'], env);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('/missing/unkernel');
    }
    expect(run(['unkernel', 'mariadb', 'start', '--port', '65536'], env).status).not.toBe(0);
    expect(run(['postgres', 'start', '--help'], env).stdout).not.toContain('--branch');
    expect(vm(['postgres', 'start', '--help'], env).stdout).toContain('--branch');
    for (const args of [['duckdb', 'start'], ['--libkrun', '--unkernel', 'postgres', 'status'], ['--unkernel', '--libkrun', 'postgres', 'status']]) {
      expect(run(args, env).status).not.toBe(0);
    }
    expect(run(['--no-color', 'pg', 'status'], env).stdout.trim()).toBe('stopped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const {name,profile} of all) {
  test(`${name}: capabilities and SQL argument forwarding appear in help`, () => {
    const help=vm([name,'--help']); expect(help.status,help.stderr).toBe(0);
    for (const cmd of ['start','stop','branch','checkout','status','--branch']) expect(help.stdout).toContain(cmd);
    expect(help.stdout.includes('token')).toBe(profile.hasToken);
    expect(help.stdout.includes('studio')).toBe(profile.dialect !== '');
    expect(help.stdout.includes('migrate')).toBe(name==='postgres');
    expect(vm([name,profile.clientName,'--help']).status).toBe(0);
    expect(vm([name,'branch','--help']).stdout).toContain('--port');
  });
  test(`${name}: existing state and branch selection are adopted without booting or rewriting data`, () => {
    const dir=mkdtempSync(join(tmpdir(),'dbsandbox-adopt-')), tool=profile.tool;
    const state={os:'linux',version:profile.defaultTag,port:profile.guestPort+10000,user:'app',password:'unit-password',db:'demo',branch:'main',cpus:2,mem:1024};
    const child=instanceName(tool)('feature'), next={...state,port:state.port+1,branch:'feature'};
    try {
      mkdirSync(join(dir,tool)); mkdirSync(join(dir,child));
      const original=JSON.stringify(state);
      writeFileSync(join(dir,tool,'state.json'),original);
      writeFileSync(join(dir,child,'state.json'),JSON.stringify(next));
      writeFileSync(join(dir,tool,'branches.json'),JSON.stringify([{name:'feature',tool:child,running:false}]));
      writeFileSync(join(dir,tool,'active.json'),JSON.stringify('feature'));
      const env={XDG_CONFIG_HOME:dir};
      const expected=profile.url(state.version)({user:state.user,password:state.password,db:state.db});
      expect(vm([name,'url'],env).stdout.trim()).toBe(expected(next.port));
      expect(vm([name,'--branch','main','url'],env).stdout.trim()).toBe(expected(state.port));
      expect(vm([name,'checkout','main'],env).status).toBe(0);
      expect(vm([name,'url'],env).stdout.trim()).toBe(expected(state.port));
      expect(readFileSync(join(dir,tool,'state.json'),'utf8')).toBe(original);
      if (profile.hasToken) expect(vm([name,'token'],env).stdout.trim()).toBe(state.password);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
}

test('unsupported versions and platforms fail before touching the VM runtime', () => {
  const dir=mkdtempSync(join(tmpdir(),'dbsandbox-invalid-'));
  try {
    const env={XDG_CONFIG_HOME:dir};
    for (const args of [['duckdb','start','linux','1.5.6'],['duckdb','start','--port','0'],['duckdb','start','--password','bad'],['sqlite','start','freebsd']]) {
      const r=vm(args,env); expect(r.status).not.toBe(0); expect(r.stderr).not.toContain('ENOENT');
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

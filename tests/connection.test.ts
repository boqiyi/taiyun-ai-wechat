import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Window } from 'happy-dom';
import { commandProfile, connectSocket, loadConnectionConfig } from '../vendor/baoyu-wechat/connection.ts';
import { ConnectionError, Deadline, Diagnostics } from '../vendor/baoyu-wechat/diagnostics.ts';
import { BrowserDriver } from '../vendor/baoyu-wechat/browser.ts';
import { parseArgs, runBridge } from '../scripts/wechat_bridge.ts';

// All endpoints bind to loopback and all state belongs to mkdtemp. Process mocks
// run in separate Bun processes, so they cannot replace imports in other suites.
const cleanups: Array<() => unknown | Promise<unknown>> = [];
const stages = ['find_session', 'launch_browser', 'wait_debug_port', 'connect_cdp',
  'find_wechat_page', 'check_login', 'verify_nickname'];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-connection-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const deadline = (ms = 2000) => {
  const d = new Deadline(Date.now() + ms);
  cleanups.push(() => d.close());
  return d;
};
const until = async (condition: () => boolean, ms = 1500) => {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('Local mock did not reach expected state');
    await Bun.sleep(10);
  }
};
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface CdpOptions {
  targets?: Array<{ targetId: string; type: string; url: string }>;
  url?: string;
  nickname?: string | null;
  captcha?: boolean;
  debugFailure?: boolean;
  rejectHandshake?: boolean;
  stallMethod?: string;
}
function localCdp(options: CdpOptions = {}) {
  const win = new Window({ url: options.url ?? 'https://mp.weixin.qq.com/cgi-bin/home?token=local-only',
    settings: { enableJavaScriptEvaluation: false, disableCSSFileLoading: true,
      disableJavaScriptFileLoading: true, disableIframePageLoading: true } });
  // happy-dom 20 on Bun does not populate this VM intrinsic when evaluation is disabled.
  (win as any).SyntaxError = SyntaxError;
  (win as any).wx = { commonData: { data: { nick_name: options.nickname === undefined ? '测试公众号' : options.nickname } } };
  if (options.captcha) win.document.body.innerHTML = '<input name="verifycode">';
  const requests: any[] = [];
  let connections = 0, closes = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === '/json/version') return options.debugFailure
        ? new Response('not a debug endpoint', { status: 503 })
        : Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/local` });
      if (options.rejectHandshake) return new Response('denied', { status: 403 });
      if (server.upgrade(req)) return;
      return new Response('unknown local route', { status: 404 });
    },
    websocket: {
      open() { connections++; },
      close() { closes++; },
      async message(ws, raw) {
        const request = JSON.parse(String(raw)); requests.push(request);
        if (request.method === options.stallMethod) return;
        let result: any = {};
        try {
          switch (request.method) {
            case 'Target.getTargets': result = { targetInfos: options.targets ?? [{
              targetId: 'local-page', type: 'page', url: win.location.href,
            }] }; break;
            case 'Target.attachToTarget': result = { sessionId: 'local-session' }; break;
            case 'Page.enable': case 'Runtime.enable': case 'DOM.enable': break;
            case 'Runtime.evaluate': {
              // Execute the production expression (including its deadline guard).
              // Do not provide fetch or any other route to a remote account.
              if (/\bfetch\s*\(/.test(request.params.expression)) throw new Error('Remote fetch forbidden in local mock');
              const execute = new Function('window', 'document', 'location', 'fetch',
                `return (${request.params.expression});`);
              result = { result: { value: await execute(win, win.document, win.location, undefined) } };
              break;
            }
            default: throw new Error('Unexpected CDP method ' + request.method);
          }
          ws.send(JSON.stringify({ id: request.id, result }));
        } catch (error: any) {
          ws.send(JSON.stringify({ id: request.id, error: { code: -32000, message: error.message } }));
        }
      },
    },
  });
  cleanups.push(async () => { await server.stop(true); await win.happyDOM.close(); });
  return { endpoint: `http://127.0.0.1:${server.port}`, socket: `ws://127.0.0.1:${server.port}/devtools/browser/local`,
    requests, get connections() { return connections; }, get closes() { return closes; } };
}
function config(dir: string, value: unknown) {
  const file = path.join(dir, '连接 配置.json');
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}
function browser(mock: ReturnType<typeof localCdp>) {
  const dir = temp(), diag = new Diagnostics(path.join(dir, 'progress.json'));
  const driver = new BrowserDriver(dir, 3000, '测试公众号', {
    connectionConfig: config(dir, { mode: 'cdp', endpoint: mock.endpoint }), diagnostics: diag,
  });
  cleanups.push(() => driver.close());
  return { dir, driver, diag };
}
function failedStage(diag: Diagnostics, stage: string, previous: string | null, code: string) {
  const snapshot = diag.snapshot();
  expect(snapshot.current_stage).toBe(stage);
  expect(snapshot.last_completed_stage).toBe(previous);
  expect(snapshot.error).toMatchObject({ code });
  expect(snapshot.events.filter(e => e.event === 'failed').map(e => e.stage)).toEqual([stage]);
  expect(snapshot.events.some(e => e.event === 'end' && e.stage === stage)).toBe(false);
  expect(snapshot.events.some(e => stages.indexOf(e.stage) > stages.indexOf(stage))).toBe(false);
  if (diag.file) expect(JSON.parse(fs.readFileSync(diag.file, 'utf8'))).toEqual(snapshot);
}
async function isolated(source: string) {
  const child = Bun.spawn([process.execPath, '--eval', source], {
    cwd: path.resolve(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, WECHAT_BROWSER_DEBUG_PORT: '', WECHAT_BRIDGE_WORKER: '' },
  });
  cleanups.push(() => { try { child.kill(); } catch {} });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  return JSON.parse(stdout);
}

describe('connection configuration and CLI options', () => {
  test.each(['http://127.0.0.1:1', 'https://127.0.0.1:1', 'ws://127.0.0.1:1/local', 'wss://127.0.0.1:1/local'])
  ('explicit CDP %s loads without creating a dedicated profile', endpoint => {
    const dir = temp(), value = { mode: 'cdp' as const, endpoint };
    expect(loadConnectionConfig(dir, config(dir, value))).toEqual(value);
    expect(fs.readdirSync(dir)).toEqual(['连接 配置.json']);
  });
  test('dedicated config preserves the exact absolute executable and Unicode profile', () => {
    const dir = temp(), value = { mode: 'dedicated' as const, executable: process.execPath, profile: path.join(dir, '隔离 profile') };
    expect(loadConnectionConfig(dir, config(dir, value))).toEqual(value);
    expect(fs.existsSync(value.profile)).toBe(false);
  });
  test.each([
    { mode: 'auto' }, { mode: 'cdp', endpoint: 'ftp://127.0.0.1' },
    { mode: 'cdp', endpoint: 'http://user:password@127.0.0.1' },
    { mode: 'cdp', endpoint: 'ws://user:password@127.0.0.1' },
    { mode: 'dedicated', executable: 'relative.exe', profile: os.tmpdir() },
    { mode: 'dedicated', executable: process.execPath, profile: 'relative-profile' },
  ])('invalid configuration fails before profile creation: %j', value => {
    const dir = temp();
    expect(() => loadConnectionConfig(dir, config(dir, value))).toThrow(ConnectionError);
    expect(fs.readdirSync(dir)).toEqual(['连接 配置.json']);
  });
  test('missing explicitly selected config never creates a default config or profile', () => {
    const dir = temp();
    expect(() => loadConnectionConfig(dir, path.join(dir, 'missing.json'))).toThrow('does not exist');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  test('CLI retains connection config, absolute deadline and progress output', () => {
    const dir = temp(), end = Date.now() + 10000, file = path.join(dir, 'progress.json');
    const options = parseArgs(['check', '--account-name','测试公众号','--state-dir', dir, '--connection-config', '连接.json',
      '--deadline-ms', String(end), '--progress-file', file]);
    expect(options).toMatchObject({ connectionConfig: '连接.json', deadlineMs: end, progressFile: file });
    for (const value of ['0', '-1', 'NaN', '1.5', 'Infinity'])
      expect(() => parseArgs(['check', '--account-name','测试公众号','--deadline-ms', value])).toThrow('Invalid --deadline-ms');
  });
});

describe('real staged connection over local HTTP/WebSocket', () => {
  test('successful check completes the seven stages and disconnects without closing a browser', async () => {
    const mock = localCdp(), { driver, diag } = browser(mock);
    await driver.check();
    expect(driver.accountName).toBe('测试公众号');
    expect(diag.snapshot().events.filter(e => e.event === 'end').map(e => e.stage).slice(0, stages.length)).toEqual(stages);
    expect(diag.last_completed_stage).toBe('verify_nickname');
    expect(mock.requests.filter(r => r.method === 'Runtime.evaluate').every(r =>
      r.params.expression.includes('Date.now() >=') && !r.params.expression.includes('(0, eval)'))).toBe(true);
    driver.close(); await until(() => mock.closes === 1);
    expect(mock.requests.some(r => ['Browser.close', 'Target.closeTarget', 'Target.createTarget'].includes(r.method))).toBe(false);
  });
  test('wait_debug_port failure on explicit CDP never falls back to launching', async () => {
    const mock = localCdp({ debugFailure: true }), { dir, driver, diag } = browser(mock);
    await expect(driver.check()).rejects.toMatchObject({ code: 'DEBUG_PORT_UNAVAILABLE' });
    failedStage(diag, 'wait_debug_port', 'launch_browser', 'DEBUG_PORT_UNAVAILABLE');
    expect(diag.events.some(e => e.event === 'launch_skipped')).toBe(true);
    expect(diag.events.some(e => e.event === 'browser_started')).toBe(false);
    expect(mock.connections).toBe(0);
    expect(fs.existsSync(path.join(dir, 'runtime-profile'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'session.json'))).toBe(false);
  });
  test('connect_cdp reports a rejected WebSocket handshake', async () => {
    const mock = localCdp({ rejectHandshake: true }), { driver, diag } = browser(mock);
    await expect(driver.check()).rejects.toMatchObject({ code: 'CDP_CONNECT_FAILED' });
    failedStage(diag, 'connect_cdp', 'wait_debug_port', 'CDP_CONNECT_FAILED');
  });
  test.each(['no-page', 'hostname-spoof'])('find_wechat_page rejects %s', async kind => {
    const targets = kind === 'no-page' ? [] : [{ targetId: 'spoof', type: 'page', url: 'https://mp.weixin.qq.com.evil.invalid/' }];
    const mock = localCdp({ targets }), { driver, diag } = browser(mock);
    await expect(driver.check()).rejects.toMatchObject({ code: 'WECHAT_PAGE_NOT_FOUND' });
    failedStage(diag, 'find_wechat_page', 'connect_cdp', 'WECHAT_PAGE_NOT_FOUND');
    await until(() => mock.closes === 1);
    expect(mock.requests.some(r => r.method === 'Target.attachToTarget')).toBe(false);
  });
  test.each([
    { url: 'https://mp.weixin.qq.com/', code: 'LOGIN_REQUIRED' },
    { url: 'https://mp.weixin.qq.com/cgi-bin/home', code: 'LOGIN_REQUIRED' },
    { captcha: true, code: 'CAPTCHA_REQUIRED' },
  ])('check_login refuses %j before reading the nickname', async options => {
    const mock = localCdp(options), { driver, diag } = browser(mock);
    await expect(driver.check()).rejects.toMatchObject({ code: options.code });
    failedStage(diag, 'check_login', 'find_wechat_page', options.code);
    expect(mock.requests.some(r => r.params?.expression?.includes('nick_name'))).toBe(false);
    await until(() => mock.closes === 1);
  });
  test.each([{ nickname: null, code: 'ACCOUNT_UNCONFIRMED' }, { nickname: '另一个账号', code: 'ACCOUNT_MISMATCH' }])
  ('verify_nickname refuses %j and closes the connection', async options => {
    const mock = localCdp(options), { driver, diag } = browser(mock);
    await expect(driver.check()).rejects.toMatchObject({ code: options.code });
    failedStage(diag, 'verify_nickname', 'check_login', options.code);
    await until(() => mock.closes === 1);
  });
  test('runBridge propagates connection settings and persists the last failed stage', async () => {
    const mock = localCdp({ nickname: '错误账号' }), dir = temp(), progressFile = path.join(dir, '进度.json');
    const result = await runBridge({ command: 'check', dryRun: false, accountName:'测试公众号', stateDir: dir, timeoutMs: 3000,
      connectionConfig: config(dir, { mode: 'cdp', endpoint: mock.endpoint }), progressFile });
    expect(result).toMatchObject({ status: 'not_ready', error: { code: 'ACCOUNT_MISMATCH' },
      current_stage: 'verify_nickname', last_completed_stage: 'check_login', connection_cleanup: { status: 'cleaned' } });
    expect(JSON.parse(fs.readFileSync(progressFile, 'utf8'))).toEqual(result.diagnostics);
    expect(fs.readdirSync(dir).sort()).toEqual(['连接 配置.json', '进度.json'].sort());
  });
});

describe('dedicated launch failures with isolated process adapters', () => {
  test.each([
    ['"--user-data-dir=C:\\Synthetic Profile" --remote-debugging-port=9222', 'C:\\Synthetic Profile'],
    ['--remote-debugging-port=9222 "--user-data-dir=C:\\Synthetic Profile"', 'C:\\Synthetic Profile'],
    ['--user-data-dir="C:\\Synthetic Profile" --no-first-run', 'C:\\Synthetic Profile'],
    ['--user-data-dir=C:\\SyntheticProfile --no-first-run', 'C:\\SyntheticProfile'],
    ['"--user-data-dir=C:\\中文 Synthetic Profile" --type=renderer', 'C:\\中文 Synthetic Profile'],
  ])('parses the complete profile from %s', (args, expected) => {
    expect(commandProfile('"C:\\Synthetic Browser\\chrome.exe" ' + args)).toBe(expected);
  });
  test('a command without user-data-dir cannot claim profile ownership', () => {
    expect(commandProfile('"C:\\Synthetic Browser\\chrome.exe" --profile-directory="Default"')).toBeUndefined();
  });
  test.each(['conflict', 'no-debug-port', 'whole-quoted-no-debug-port', 'spawn-error', 'exit', 'renderer-child'])
  ('%s uses real connection stages without starting a browser', async kind => {
    const dir = temp(), profile = path.join(dir, '独立 profile');
    const result = await isolated(`
      import { spyOn } from 'bun:test';
      import * as cp from 'node:child_process';
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      import { promisify } from 'node:util';
      import fs from 'node:fs';
      const kind=${JSON.stringify(kind)}, profile=${JSON.stringify(profile)}, dir=${JSON.stringify(dir)};
      let launches=0;
      const command=kind==='whole-quoted-no-debug-port'?'fake-browser "--user-data-dir='+profile+'"':'fake-browser --user-data-dir="'+profile+'"';
      const rows=kind==='conflict'?[{pid:11,command},{pid:12,command}]:kind.endsWith('no-debug-port')?[{pid:11,command}]:
        kind==='renderer-child'?[{pid:11,command:command+' --type=renderer'}]:[];
      spyOn(cp,'execFile').mockImplementation((...args)=>{ const callback=args.at(-1); queueMicrotask(()=>callback(null, process.platform==='win32'
          ? JSON.stringify(rows.map(p=>({ProcessId:p.pid,CommandLine:p.command})))
          : rows.map(p=>p.pid+' '+p.command).join('\\n'),'')); });
      Object.defineProperty(cp.execFile,promisify.custom,{configurable:true,value:async()=>({stdout:process.platform==='win32'
        ? JSON.stringify(rows.map(p=>({ProcessId:p.pid,CommandLine:p.command})))
        : rows.map(p=>p.pid+' '+p.command).join('\\n'),stderr:''})});
      spyOn(cp,'spawn').mockImplementation(()=>{
          launches++; const child=new EventEmitter(); child.stderr=new PassThrough(); child.pid=999999; child.unref=()=>{};
          queueMicrotask(()=>{
            if(kind==='exit') { child.emit('spawn'); setTimeout(()=>{child.stderr.write('authorization: private-exit-secret');child.emit('exit',23,null);child.stderr.end();},10); }
            else child.emit('error',Object.assign(new Error('synthetic executable unavailable'),{code:'ENOENT'}));
          }); return child;
      });
      const {openConnection}=await import(${JSON.stringify(new URL('../vendor/baoyu-wechat/connection.ts', import.meta.url).href)});
      const {Deadline,Diagnostics}=await import(${JSON.stringify(new URL('../vendor/baoyu-wechat/diagnostics.ts', import.meta.url).href)});
      const d=new Deadline(Date.now()+4000), diag=new Diagnostics(); let error;
      try { await openConnection({mode:'dedicated',executable:process.execPath,profile},dir,d,diag); }
      catch(e) { error={code:e.code,message:e.message}; } finally {d.close();}
      process.stdout.write(JSON.stringify({error,launches,...diag.snapshot()}));
    `);
    const expected = kind === 'conflict' ? ['find_session', null, 'SESSION_CONFLICT']
      : kind.endsWith('no-debug-port') ? ['find_session', null, 'SESSION_CONTROL_UNAVAILABLE']
      : kind === 'exit' ? ['wait_debug_port', 'launch_browser', 'BROWSER_EXITED']
      : ['launch_browser', 'find_session', 'ENOENT'];
    expect(result).toMatchObject({ current_stage: expected[0], last_completed_stage: expected[1], error: { code: expected[2] } });
    expect(result.launches).toBe(kind === 'conflict' || kind.endsWith('no-debug-port') ? 0 : 1);
    expect(JSON.stringify(result)).not.toContain('private-exit-secret');
    expect(result.events.some((e: any) => e.stage === expected[0] && e.event === 'failed')).toBe(true);
  }, 10000);
});

describe('shared deadline and durable diagnostics', () => {
  test.each(['cancel', 'expire'])('%s closes a WebSocket still waiting for its handshake', async mode => {
    const sockets = new Set<net.Socket>(); let received = false, closed = false;
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('data', () => { received = true; });
      socket.on('close', () => { closed = true; sockets.delete(socket); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
    const d = deadline(mode === 'expire' ? 300 : 2000);
    const pending = connectSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/never-upgrade`, d)
      .then(() => null, error => error);
    await until(() => received);
    if (mode === 'cancel') d.cancel();
    expect(await pending).toMatchObject({ code: 'TIMEOUT' });
    await until(() => closed);
    expect(d.controller.signal.aborted).toBe(true);
  });
  test('cancellation rejects pending CDP work and prevents further sends', async () => {
    const mock = localCdp({ stallMethod: 'Target.getTargets' }), d = deadline();
    const cdp = await connectSocket(mock.socket, d);
    const pending = cdp.send('Target.getTargets').then(() => null, error => error);
    await until(() => mock.requests.length === 1); d.cancel();
    expect(await pending).toMatchObject({ code: 'CDP_CLOSED' });
    expect(() => cdp.send('Page.enable')).toThrow('Shared operation deadline exceeded');
    await until(() => mock.closes === 1);
    expect(mock.requests).toHaveLength(1);
  });
  test('absolute deadline overrides the driver timeout and rejects before connecting', async () => {
    const mock = localCdp(), dir = temp(), diag = new Diagnostics();
    const driver = new BrowserDriver(dir, 30000, '测试公众号', { deadlineMs: Date.now() - 1, diagnostics: diag,
      connectionConfig: config(dir, { mode: 'cdp', endpoint: mock.endpoint }) });
    cleanups.push(() => driver.close());
    await expect(driver.check()).rejects.toMatchObject({ code: 'TIMEOUT' });
    failedStage(diag, 'find_session', null, 'TIMEOUT'); expect(mock.connections).toBe(0);
  });
  test('cancel interrupts deadline.sleep rather than waiting out the polling interval', async () => {
    const d = deadline(), pending = d.sleep(10000).then(() => null, error => error);
    d.cancel(); expect(await pending).toMatchObject({ code: 'TIMEOUT' });
    expect(() => d.remaining()).toThrow('Shared operation deadline exceeded');
  });
  test('failed stages persist structured errors with secrets redacted recursively', async () => {
    const dir = temp(), diag = new Diagnostics(path.join(dir, 'nested', '进度.json'));
    await diag.stage('find_session', async () => undefined);
    diag.note({ authorization: 'Bearer private-header', nested: { token: 'private-token',
      url: 'ws://user:private-password@127.0.0.1?access_token=private-query' } });
    await expect(diag.stage('launch_browser', async () => {
      throw new ConnectionError('BROWSER_START_FAILED', 'https://u:private-password@127.0.0.1/?token=private-error');
    })).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    const text = fs.readFileSync(diag.file!, 'utf8');
    for (const secret of ['private-header', 'private-token', 'private-password', 'private-query', 'private-error'])
      expect(text).not.toContain(secret);
    failedStage(diag, 'launch_browser', 'find_session', 'BROWSER_START_FAILED');
    expect(fs.readdirSync(path.dirname(diag.file!))).toEqual(['进度.json']);
  });
  test('supervisor kills a stuck worker and reports the last persisted stage beyond connection setup', async () => {
    const dir = temp(), file = path.join(dir, 'progress.json');
    const result = await isolated(`
      import { spyOn } from 'bun:test';
      import * as cp from 'node:child_process';
      const realSpawn=cp.spawn;
      const file=${JSON.stringify(file)}; let worker, forwarded;
      const workerCode=${JSON.stringify(`
        import fs from 'node:fs';
        process.send({type:'wechat_progress',current_stage:'verify_nickname',last_completed_stage:'check_login'});
        fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({current_stage:'edit_upload_save',last_completed_stage:'verify_nickname',
          events:[{stage:'edit_upload_save',event:'start'}],error:null,token:'worker-secret'}));
        setInterval(()=>{},1000);
      `)};
      spyOn(cp,'spawn').mockImplementation((exe,args,options)=>{
        forwarded=args; worker=realSpawn(exe,['--eval',workerCode],options);return worker;
      });
      const {supervisedCli,parseArgs}=await import(${JSON.stringify(new URL('../scripts/wechat_bridge.ts', import.meta.url).href)});
      const args=['publish','--state-dir',${JSON.stringify(dir)},'--timeout-ms','1200','--progress-file',file,
        '--markdown',${JSON.stringify(path.join(import.meta.dir, 'fixtures', 'wechat', '文章.md'))},
        '--title','supervisor local test','--theme','warm','--operation-id','supervisor-timeout'];
      const result=await supervisedCli(parseArgs([...args,'--account-name','测试公众号']),[...args,'--account-name','测试公众号']);
      await new Promise(resolve=>{if(worker.exitCode!==null || worker.signalCode)resolve();else worker.once('close',resolve);});
      process.stdout.write(JSON.stringify({result,forwarded,killed:worker.killed}));
    `);
    expect(result.result).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation', error: { code: 'TIMEOUT' },
      current_stage: 'edit_upload_save', last_completed_stage: 'verify_nickname', diagnostics_file: file,
      diagnostics: { token: '[REDACTED]' } });
    expect(result.killed).toBe(true);
    expect(result.forwarded).toContain('--deadline-ms');
    expect(result.forwarded.filter((v: string) => v === '--progress-file')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('worker-secret');
  }, 10000);
  test('supervisor redacts complete stderr lines across chunks and flushes an unterminated final line', async () => {
    const dir = temp();
    const result = await isolated(`
      import {spyOn} from 'bun:test';
      import * as cp from 'node:child_process';
      const realSpawn=cp.spawn, emitted=[], snapshots=[];
      spyOn(process.stderr,'write').mockImplementation(value=>{emitted.push(String(value));return true;});
      const workerCode=${JSON.stringify(`
        import process from 'node:process';
        process.send({type:'wechat_progress',current_stage:'latest_data',last_completed_stage:'verify_nickname'});
        const pieces=['token=synthetic-split-','TOKEN-SECRET\\n','authoriz','ation: Bearer synthetic-auth-',
          'SECRET\\r\\n','diagnostic end\\nrefresh_token=synthetic-tail-','SECRET'];
        for(const piece of pieces) await new Promise(resolve=>{process.once('message',resolve);process.stderr.write(piece);});
        process.stdout.write(JSON.stringify({status:'unavailable',error:null}));
        process.disconnect();
      `)};
      spyOn(cp,'spawn').mockImplementation((exe,args,options)=>{
        const worker=realSpawn(exe,['--eval',workerCode],options);
        worker.stderr.on('data',()=>queueMicrotask(()=>{
          snapshots.push(emitted.join(''));worker.send({type:'next_chunk'});
        }));return worker;
      });
      const {supervisedCli,parseArgs}=await import(${JSON.stringify(new URL('../scripts/wechat_bridge.ts', import.meta.url).href)});
      const args=['latest','--state-dir',${JSON.stringify(dir)},'--timeout-ms','4000'];
      const result=await supervisedCli(parseArgs([...args,'--account-name','测试公众号']),[...args,'--account-name','测试公众号']);
      process.stdout.write(JSON.stringify({result,snapshots,emitted}));
    `);
    const first = 'token=[REDACTED]\n', second = 'authorization: [REDACTED]\r\n';
    expect(result.emitted.join('')).toBe(first + second + 'diagnostic end\nrefresh_token=[REDACTED]');
    expect(result.result).toMatchObject({ status: 'unavailable', error: null,
      current_stage: 'latest_data', last_completed_stage: 'verify_nickname' });
    expect(result.snapshots).toEqual(['', first, first, first, first + second,
      first + second + 'diagnostic end\n', first + second + 'diagnostic end\n']);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(JSON.stringify(result)).not.toContain('synthetic-');
  }, 10000);
});

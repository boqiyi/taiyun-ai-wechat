import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findChromeExecutable, getFreePort, type CdpConnection } from './cdp.ts';
import { Deadline, Diagnostics, ConnectionError, redact } from './diagnostics.ts';

export interface ConnectionConfig { mode: 'dedicated'|'cdp'; executable?: string; profile?: string; endpoint?: string }
export function loadConnectionConfig(stateDir: string, file?: string): ConnectionConfig {
  const target=file || path.join(stateDir,'connection.json');
  let config: ConnectionConfig;
  if (fs.existsSync(target)) config=JSON.parse(fs.readFileSync(target,'utf8'));
  else {
    if(file)throw new ConnectionError('CONFIG_NOT_FOUND','Connection config does not exist');
    config={mode:'dedicated',executable:findChromeExecutable(),profile:path.join(stateDir,'runtime-profile')};
    fs.mkdirSync(stateDir,{recursive:true});fs.writeFileSync(target,JSON.stringify(config,null,2));
  }
  if(!['dedicated','cdp'].includes(config.mode))throw new ConnectionError('INVALID_CONFIG','Expected dedicated or cdp mode');
  if(config.mode==='cdp') { const u=new URL(config.endpoint || '');if(!['http:','https:','ws:','wss:'].includes(u.protocol) || u.username || u.password)throw new ConnectionError('INVALID_CONFIG','Invalid CDP endpoint'); }
  else if(!config.executable || !path.isAbsolute(config.executable) || !fs.existsSync(config.executable) || !config.profile || !path.isAbsolute(config.profile))throw new ConnectionError('INVALID_CONFIG','Dedicated mode requires an existing absolute executable and absolute profile');
  return config;
}
// Unlike the upstream handshake, cancellation closes a socket that has not opened yet.
export async function connectSocket(url: string, deadline: Deadline): Promise<CdpConnection> {
  deadline.remaining();const ws=new WebSocket(url);const signal=deadline.controller.signal;
  await new Promise<void>((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);ws.removeEventListener('open',opened);ws.removeEventListener('error',error);};
    const abort=()=>{done();ws.close();reject(new ConnectionError('TIMEOUT','CDP handshake cancelled'));};
    const opened=()=>{done();resolve();};const error=()=>{done();ws.close();reject(new ConnectionError('CDP_CONNECT_FAILED','WebSocket handshake failed'));};
    const timer=setTimeout(abort,Math.min(15000,deadline.remaining()));signal.addEventListener('abort',abort,{once:true});ws.addEventListener('open',opened);ws.addEventListener('error',error);
  });
  let next=0;const pending=new Map<number,any>();const handlers=new Map<string,Set<(data:any)=>void>>();
  const rejectAll=()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(new ConnectionError('CDP_CLOSED','CDP connection closed'));}pending.clear();};
  ws.addEventListener('message',event=>{try{const msg=JSON.parse(String(event.data));if(msg.id){const p=pending.get(msg.id);if(p){pending.delete(msg.id);clearTimeout(p.timer);msg.error?p.reject(new ConnectionError('CDP_ERROR',msg.error.message)):p.resolve(msg.result);}}else if(msg.method)handlers.get(msg.method)?.forEach(fn=>fn(msg.params));}catch{}});
  ws.addEventListener('close',rejectAll);
  const close=()=>{signal.removeEventListener('abort',close);ws.close();rejectAll();};signal.addEventListener('abort',close,{once:true});
  return {
    send(method:string,params?:any,options?:any){const ms=Math.min(deadline.remaining(),options?.timeoutMs || 15000);const id=++next;if(method==='Runtime.evaluate' && params?.expression)params={...params,expression:`(() => { if(Date.now() >= ${deadline.end}) throw new Error('Deadline exceeded'); return (${params.expression}); })()`};return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(new ConnectionError('CDP_TIMEOUT',method+' timed out'));},ms);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,...(params?{params}:{}),...(options?.sessionId?{sessionId:options.sessionId}:{})}));});},
    on(method:string,fn:any){if(!handlers.has(method))handlers.set(method,new Set());handlers.get(method)!.add(fn);},
    off(method:string,fn:any){handlers.get(method)?.delete(fn);},close,
  } as unknown as CdpConnection;
}
async function processes(deadline: Deadline): Promise<Array<{pid:number;command:string}>> {
  if(process.platform==='win32') {
    const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',"[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('msedge.exe','chrome.exe','chromium.exe') } | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress"],{windowsHide:true,encoding:'utf8',timeout:Math.min(10000,deadline.remaining())});
    const data=JSON.parse(stdout || '[]');return (Array.isArray(data)?data:[data]).map(p=>({pid:p.ProcessId,command:p.CommandLine || ''}));
  }
  const {stdout}=await promisify(execFile)('ps',['-eo','pid=,args='],{encoding:'utf8',timeout:Math.min(5000,deadline.remaining())});return stdout.split('\n').flatMap(line=>{const m=line.trim().match(/^(\d+)\s+(.*)$/);return m?[{pid:Number(m[1]),command:m[2]!}]:[];});
}
export function commandProfile(command:string) {return command.match(/(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+))/)?.slice(1).find(Boolean);}
const samePath=(a:string,b:string)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
export async function openConnection(config: ConnectionConfig, stateDir: string, deadline: Deadline, diag: Diagnostics): Promise<CdpConnection> {
  let port=0;let owner:number|undefined;let endpoint=config.endpoint;let launched:any;let launchError:any;let exit:any;let stderr='';
  const metadata=path.join(stateDir,'session.json');
  await diag.stage('find_session',async()=>{
    deadline.remaining();if(config.mode==='cdp')return;
    const running=(await processes(deadline)).filter(p=>{const profile=commandProfile(p.command);return !/--type=/.test(p.command) && profile && samePath(profile,config.profile!);});
    if(running.length>1)throw new ConnectionError('SESSION_CONFLICT','Multiple browser processes claim the configured profile');
    if(running.length) {
      owner=running[0]!.pid;port=Number(running[0]!.command.match(/--remote-debugging-port=(\d+)/)?.[1] || 0);
      if(!port) {const file=path.join(config.profile!,'DevToolsActivePort');if(fs.existsSync(file))port=Number(fs.readFileSync(file,'utf8').split(/\r?\n/)[0]);}
      if(!port)throw new ConnectionError('SESSION_CONTROL_UNAVAILABLE','Configured profile is running without a discoverable debug port; keep the browser open and resolve its control entry');
      diag.note({event:'reusing_session',pid:owner,port,profile:config.profile});
    }
  });
  await diag.stage('launch_browser',async()=>{
    if(config.mode==='cdp' || owner){diag.note({event:'launch_skipped'});return;}
    deadline.remaining();port=await getFreePort();deadline.remaining();fs.mkdirSync(config.profile!,{recursive:true});
    launched=spawn(config.executable!,[`--remote-debugging-port=${port}`,'--remote-debugging-address=127.0.0.1',`--user-data-dir=${config.profile}`,'--enable-automation','--no-first-run','--no-default-browser-check','https://mp.weixin.qq.com/'],{detached:true,windowsHide:false,stdio:['ignore','ignore','pipe']});
    launched.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+String(chunk)).slice(-4096);});
    launched.on('error',(error:Error)=>{launchError=error;});launched.on('exit',(code:number,signal:string)=>{exit={code,signal};diag.note({event:'browser_exit',pid:launched.pid,...exit,stderr:redact(stderr)});});
    await new Promise<void>((resolve,reject)=>{launched.once('spawn',resolve);launched.once('error',reject);});
    owner=launched.pid;diag.note({event:'browser_started',pid:owner,port,executable:config.executable,profile:config.profile});
    fs.writeFileSync(metadata,JSON.stringify({pid:owner,port,profile:config.profile,executable:config.executable,created_at:new Date().toISOString()},null,2));launched.unref();
  });
  const ws=await diag.stage('wait_debug_port',async()=>{
    if(endpoint?.startsWith('ws'))return endpoint;
    const u=new URL('/json/version',endpoint || `http://127.0.0.1:${port}`);let last='';const stageEnd=Math.min(deadline.end,Date.now()+15000);
    while(true) {
      deadline.remaining();if(launchError)throw new ConnectionError('BROWSER_START_FAILED',launchError.message);
      if(exit)throw new ConnectionError('BROWSER_EXITED',`Browser exited (${exit.code}); ${redact(stderr)}`);
      try{const response=await fetch(u,{signal:AbortSignal.any([deadline.controller.signal,AbortSignal.timeout(Math.min(1500,deadline.remaining()))])});const data=await response.json() as any;if(!data.webSocketDebuggerUrl)throw new Error('No browser websocket');return String(data.webSocketDebuggerUrl);}
      catch(error:any){last=error.message;if(config.mode==='cdp' || Date.now()>=stageEnd)throw new ConnectionError(owner&&!launched?'SESSION_CONTROL_UNAVAILABLE':'DEBUG_PORT_UNAVAILABLE',redact(last));await deadline.sleep(200);}
    }
  });
  return await diag.stage('connect_cdp',async()=>{
    const cdp=await connectSocket(ws,deadline);
    try {
      if(config.mode==='dedicated') {
        const data=await cdp.send<any>('Browser.getBrowserCommandLine');const args=(data.arguments || []) as string[];const profile=args.find(a=>a.startsWith('--user-data-dir='))?.slice(16);const actualPort=Number(args.find(a=>a.startsWith('--remote-debugging-port='))?.split('=')[1]);
        if(!profile || !samePath(profile,config.profile!) || actualPort!==port)throw new ConnectionError('SESSION_IDENTITY_MISMATCH','Debug endpoint does not match configured profile and port');
        const running=await processes(deadline);if(!running.some(p=>p.pid===owner && commandProfile(p.command) && samePath(commandProfile(p.command)!,config.profile!)))throw new ConnectionError('SESSION_IDENTITY_MISMATCH','Browser process/profile ownership changed');
        fs.writeFileSync(metadata,JSON.stringify({pid:owner,port,profile:config.profile,executable:config.executable,verified_at:new Date().toISOString()},null,2));
      }
      return cdp;
    }catch(error){cdp.close();throw error;}
    finally {launched?.stderr?.destroy();}
  });
}

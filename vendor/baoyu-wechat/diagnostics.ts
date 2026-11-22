import fs from 'node:fs';
import path from 'node:path';

export class ConnectionError extends Error { constructor(public code: string, message: string) { super(message); } }
export function redact<T>(value: T): T {
  if (typeof value === 'string') return value
    .replace(/((?:cookie|set-cookie|authorization|proxy-authorization)\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/((?:access_token|refresh_token|token|secret|password|passwd|credential|session_key)\s*["']?\s*[:=]\s*["']?)[^\s&"',;}]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/|wss?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@') as T;
  if (Array.isArray(value)) return value.map(v => redact(v)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,/^(cookie|set-cookie|authorization|proxy-authorization|.*token|password|secret|session_key)$/i.test(k) ? '[REDACTED]' : redact(v)])) as T;
  return value;
}
export class Deadline {
  readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout>;
  constructor(readonly end: number) { this.timer = setTimeout(()=>this.cancel(), Math.max(1,end-Date.now())); this.timer.unref?.(); }
  remaining() { if (this.controller.signal.aborted || Date.now() >= this.end) { this.cancel(); throw new ConnectionError('TIMEOUT','Shared operation deadline exceeded'); } return this.end-Date.now(); }
  cancel() { if (!this.controller.signal.aborted) this.controller.abort(); }
  close() { clearTimeout(this.timer); this.cancel(); }
  async sleep(ms: number) {
    const n=Math.min(ms,this.remaining());
    await new Promise<void>((resolve,reject)=>{
      const done=()=>{clearTimeout(timer);this.controller.signal.removeEventListener('abort',abort);};
      const abort=()=>{done();reject(new ConnectionError('TIMEOUT','Operation cancelled'));};
      const timer=setTimeout(()=>{done();resolve();},n);this.controller.signal.addEventListener('abort',abort,{once:true});
    });this.remaining();
  }
}
export class Diagnostics {
  current_stage: string | null=null;
  last_completed_stage: string | null=null;
  error: unknown=null;
  events: any[]=[];
  constructor(readonly file?: string) {}
  snapshot() { return redact({current_stage:this.current_stage,last_completed_stage:this.last_completed_stage,error:this.error,events:this.events}); }
  persist() {
    const data=this.snapshot();
    if(this.file) { fs.mkdirSync(path.dirname(this.file),{recursive:true}); const tmp=this.file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data,null,2));fs.renameSync(tmp,this.file); }
    process.send?.({type:'wechat_progress',...data});
  }
  async stage<T>(name: string, work: ()=>Promise<T>): Promise<T> {
    this.current_stage=name;const start=Date.now();this.events.push({stage:name,event:'start',at:new Date(start).toISOString()});this.persist();
    try { const result=await work();this.last_completed_stage=name;this.events.push({stage:name,event:'end',duration_ms:Date.now()-start});this.persist();return result; }
    catch(e:any) {this.error={code:e.code || 'CONNECTION_FAILED',message:e.message};this.events.push({stage:name,event:'failed',duration_ms:Date.now()-start,error:this.error});this.persist();throw e;}
  }
  note(data: unknown) {this.events.push(redact(data));this.persist();}
}

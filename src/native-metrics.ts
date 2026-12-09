/** Strata-native metrics adapter based on pi-token-speed's proven poller. */
import fs from "node:fs";
import path from "node:path";
import type { LocalConfigSnapshot } from "./types.ts";
export interface StrataSnapshot { liveTps:number; meanTps:number; ppTps:number; outputTokens:number; decodeSeconds:number; completed:boolean }
export const STRATA_POLL_INTERVAL_MS=300;
export const STRATA_FETCH_TIMEOUT_MS=500;
const num=(v:any)=>typeof v==="number"&&Number.isFinite(v)?v:0;
export function parseStrataLive(payload:any):StrataSnapshot|null {
  const l=payload?.live;
  if(!l||!["reading","generating"].includes(l.state))return null;
  return {liveTps:num(l.tok_s),meanTps:num(l.tok_s_mean),ppTps:num(l.prefill_tok_s_mean),outputTokens:num(l.generated),decodeSeconds:num(l.elapsed_s),completed:false};
}
export function parseCompletedRequest(payload:any,after=0):StrataSnapshot|null {
  if(!Array.isArray(payload?.requests))return null;
  for(const r of payload.requests){
    if(!r||typeof r.time!=="number"||r.time<=after)continue;
    const outputTokens=num(r.output_tokens),decodeTokS=num(r.decode_tok_s),decodeMs=num(r.decode_ms);
    // duration_s includes prefill: never present it as exact decode duration.
    if(outputTokens<=0||decodeTokS<=0||decodeMs<=0)continue;
    return {liveTps:decodeTokS,meanTps:decodeTokS,ppTps:0,outputTokens,decodeSeconds:decodeMs/1000,completed:true};
  }
  return null;
}
function newestTime(p:any):number {return Array.isArray(p?.requests)?p.requests.reduce((m:number,r:any)=>Math.max(m,num(r?.time)),0):0;}
export class StrataMetricsPoller {
  private timer:ReturnType<typeof setTimeout>|null=null;
  private controller:AbortController|null=null;
  private pending:Promise<any|undefined>|null=null;
  private running=false; private baseline=0; private latestSeenTime=0; private prefill=0; private sawLive=false;
  current:StrataSnapshot|null=null;
  readonly url:string; private interval:number; private timeout:number; private update?:(s:StrataSnapshot|null)=>void;
  constructor(url:string,interval=STRATA_POLL_INTERVAL_MS,timeout=STRATA_FETCH_TIMEOUT_MS,update?:(s:StrataSnapshot|null)=>void){this.url=url;this.interval=interval;this.timeout=timeout;this.update=update;}
  async start(){this.stop();this.current=null;this.baseline=0;this.latestSeenTime=0;this.prefill=0;this.sawLive=false;const p=await this.fetch();if(p!==undefined){this.baseline=newestTime(p);this.latestSeenTime=this.baseline;}this.running=true;this.timer=setTimeout(()=>void this.tick(),this.interval);}
  /** Reset per-request identity at the actual ModelRuntime.streamSimple boundary. */
  beginNativeRequest(){const had=this.current!==null;this.current=null;this.baseline=this.latestSeenTime;this.prefill=0;this.sawLive=false;if(had)this.update?.(null);}
  async finalizeRequest(){const p=await this.fetch();if(p!==undefined){this.latestSeenTime=Math.max(this.latestSeenTime,newestTime(p));const done=parseCompletedRequest(p,this.baseline);this.baseline=this.latestSeenTime;if(done){this.current=done;this.update?.(done);return done;}}return null;}
  stop(){this.running=false;if(this.timer)clearTimeout(this.timer);this.timer=null;this.controller?.abort();this.controller=null;}
  private fetch():Promise<any|undefined>{if(this.pending)return this.pending;const c=new AbortController();this.controller=c;const t=setTimeout(()=>c.abort(),this.timeout);const task=(async()=>{try{const r=await fetch(this.url,{signal:c.signal,headers:{Accept:"application/json"}});return r.ok?await r.json():undefined;}catch{return undefined;}finally{clearTimeout(t);if(this.controller===c)this.controller=null;}})();this.pending=task;void task.finally(()=>{if(this.pending===task)this.pending=null;});return task;}
  private async tick(){if(!this.running)return;const p=await this.fetch();if(!this.running)return;if(p!==undefined){this.latestSeenTime=Math.max(this.latestSeenTime,newestTime(p));if(!this.baseline)this.baseline=newestTime(p);const l=parseStrataLive(p);if(l){this.sawLive=true;if(l.ppTps>0)this.prefill=l.ppTps;const done=parseCompletedRequest(p,this.baseline);this.current=done??{...l,ppTps:this.prefill};this.update?.(this.current);}}this.timer=setTimeout(()=>void this.tick(),this.interval);}
  async finalize(){const p=await this.fetch();let done=parseCompletedRequest(p,this.baseline);if(!done&&this.baseline>0&&!this.sawLive&&newestTime(p)===this.baseline)done=parseCompletedRequest(p,0);if(done){this.current=done;this.update?.(done);}this.stop();return this.current;}
}
/**
 * llama.cpp llama-server (verified on b12815) has no Strata /metrics: GET /metrics is
 * 501 unless started with --metrics, and then it is Prometheus text, so the poller
 * above yields nothing. Instead every streamed chat completion ends with a chunk that
 * carries a server-only `timings` object (sent with or without stream_options):
 *   {"prompt_n":18,"prompt_ms":310.8,"prompt_per_second":57.9,"predicted_n":24,"predicted_ms":264.976,"predicted_per_second":86.8,...}
 * predicted_n is every decoded token, reasoning_content included (it equals
 * usage.completion_tokens); predicted_ms is decode-only time (prefill is prompt_ms).
 * Detection is the presence of that object in the provider's own stream, so it needs
 * no extra request and cannot pick up another client's request.
 */
export function parseLlamaTimings(chunk:any):StrataSnapshot|null {
  const t=chunk?.timings;
  if(!t||typeof t!=="object")return null;
  const outputTokens=num(t.predicted_n),decodeMs=num(t.predicted_ms);
  if(outputTokens<=0||decodeMs<=0)return null;
  const tps=num(t.predicted_per_second)||outputTokens/(decodeMs/1000);
  return {liveTps:tps,meanTps:tps,ppTps:num(t.prompt_per_second),outputTokens,decodeSeconds:decodeMs/1000,completed:false};
}
/** Observes one provider request's raw stream events for llama-server timings. */
export class LlamaTimingsTap {
  /** True once any request in this run carried llama-server timings. */
  detected=false;
  private last:StrataSnapshot|null=null;
  /** Reset at the ModelRuntime.streamSimple boundary (one provider request). */
  begin(){this.last=null;}
  observe(chunk:unknown):StrataSnapshot|null {const s=parseLlamaTimings(chunk);if(s){this.last=s;this.detected=true;}return s;}
  /** Detected before the first request by probeLlamaServer, so request 1 gets live timings too. */
  markDetected(){this.detected=true;}
  /** Final timings of the request that just ended; the last timings chunk is the final one. */
  take():StrataSnapshot|null {const l=this.last;this.last=null;return l?{...l,completed:true}:null;}
  /**
   * Chain onto the caller's own onProviderStreamEvent / onPayload instead of replacing them.
   * Once this run has seen llama-server timings, later requests also ask for
   * `timings_per_token:true` (llama-server then puts timings on every chunk, so the live
   * line is measured too). Before detection, and on Strata or any other backend, the
   * request body is passed through untouched.
   */
  wrapOptions<T extends {onProviderStreamEvent?:(data:unknown,model:any)=>void|Promise<void>;onPayload?:(params:any,model:any)=>unknown}>(options:T|undefined,onLive?:(s:StrataSnapshot)=>void):T {
    const inner=options?.onProviderStreamEvent;
    const innerPayload=options?.onPayload;
    const wrapped:any={...(options??{}),onProviderStreamEvent:async(data:unknown,model:any)=>{try{const s=this.observe(data);if(s)onLive?.(s);}catch{}if(inner)await inner(data,model);}};
    if(this.detected)wrapped.onPayload=async(params:any,model:any)=>{const next=innerPayload?await innerPayload(params,model):undefined;return withTimingsPerToken(next===undefined?params:next);};
    return wrapped as T;
  }
}
/** Add llama-server's `timings_per_token` to an OpenAI chat-completions body; anything else is returned unchanged. */
export function withTimingsPerToken(params:any):any {
  if(!params||typeof params!=="object"||Array.isArray(params)||!Array.isArray(params.messages)||params.stream!==true)return params;
  return {...params,timings_per_token:true};
}
/** llama-server's GET /props (verified on b12815): build_info string + default_generation_settings object. */
export function isLlamaProps(p:any):boolean {
  return !!p&&typeof p==="object"&&typeof p.build_info==="string"&&!!p.default_generation_settings&&typeof p.default_generation_settings==="object"&&!Array.isArray(p.default_generation_settings);
}
/**
 * One check before the run, so a run's first request (often its only one) also gets
 * timings_per_token. Strata answers /metrics with JSON: then this returns false and the
 * request body stays untouched. Only when /metrics gives no JSON (llama-server: 501, or
 * Prometheus text with --metrics) is /props on the same host read.
 */
export async function probeLlamaServer(metricsUrl:string,timeoutMs=STRATA_FETCH_TIMEOUT_MS,fetchFn:typeof fetch=fetch):Promise<boolean> {
  const getJson=async(url:string):Promise<any|undefined>=>{const c=new AbortController();const t=setTimeout(()=>c.abort(),timeoutMs);try{const r=await fetchFn(url,{signal:c.signal,headers:{Accept:"application/json"}});return r.ok?await r.json():undefined;}catch{return undefined;}finally{clearTimeout(t);}};
  if(await getJson(metricsUrl)!==undefined)return false;
  let propsUrl:string;try{const u=new URL(metricsUrl);u.pathname=u.pathname.replace(/\/metrics$/i,"/props");propsUrl=u.toString();}catch{return false;}
  return isLlamaProps(await getJson(propsUrl));
}
/** Resolve metrics endpoint exclusively from the selected local Strata provider config. */
export function strataMetricsUrl(provider:string,providers:Array<{provider:string;config:any}>):string|null {
  if(!/^(?:strata|localmodel)(?:-|$)/i.test(provider))return null; // localmodel-auto = renamed strata-auto (2026-11-18)
  const c=providers.find(x=>x.provider===provider)?.config;if(typeof c?.baseUrl!=="string")return null;
  try{const u=new URL(c.baseUrl);if(!["localhost","127.0.0.1","::1","[::1]"].includes(u.hostname.toLowerCase()))return null;u.pathname=u.pathname.replace(/\/v1\/?$/i,"").replace(/\/$/,"")+"/metrics";u.search="";u.hash="";return u.toString();}catch{return null;}
}
/** Map Strata /metrics `engine` to the run's LocalConfigSnapshot; null when there is no engine object (e.g. llama-server). */
export function parseLocalConfig(payload:any):LocalConfigSnapshot|null {
  const e=payload?.engine;if(!e||typeof e!=="object"||Array.isArray(e))return null;
  const n=(v:any)=>typeof v==="number"&&Number.isFinite(v)?v:undefined;
  const s=(v:any)=>typeof v==="string"?v:typeof v==="number"&&Number.isFinite(v)?String(v):undefined;
  const out:LocalConfigSnapshot={engineModel:s(e.model),strataVersion:s(e.version),drafting:s(e.drafting),maxContext:n(e.max_context),context:n(e.context),kv:s(e.kv),kvResident:n(e.kv_resident),experts:n(e.experts),expertSlots:n(e.expert_slots),expertCacheMib:n(e.expert_cache_mib),conversationCacheMib:n(e.conversation_cache_mib),conversationCacheSlots:n(e.conversation_cache_slots),spec:n(e.spec),mtpMax:n(e.mtp_max),specMinP:s(e.spec_min_p),vramFreeMib:n(e.vram_free_mib),arenaMib:n(e.arena_mib)};
  for(const k of Object.keys(out) as (keyof LocalConfigSnapshot)[])if(out[k]===undefined)delete out[k];
  return Object.keys(out).length?out:null;
}
/** One-shot read of the engine configuration; any failure (down, timeout, non-JSON) yields undefined and never throws. */
export async function fetchLocalConfig(metricsUrl:string,timeoutMs=STRATA_FETCH_TIMEOUT_MS,fetchFn:typeof fetch=fetch):Promise<LocalConfigSnapshot|undefined> {
  const c=new AbortController();const t=setTimeout(()=>c.abort(),timeoutMs);
  try{const r=await fetchFn(metricsUrl,{signal:c.signal,headers:{Accept:"application/json"}});if(!r.ok)return undefined;return parseLocalConfig(await r.json())??undefined;}catch{return undefined;}finally{clearTimeout(t);}
}
/** Where the Strata TUI writes each model's engine log. */
export const STRATA_ENGINE_LOG_DIR="C:/AI/State/strata-tui/state/logs";
export type EngineStartArgs=Pick<LocalConfigSnapshot,"startLoggedAt"|"startSpec"|"startSpecMinP"|"startExpertCache"|"startMaxContext"|"startKv"|"startDrafting"|"startVramReserveMib"|"startConversationCacheMib"|"startConversationCacheSlots">;
/** `<dir>/<model-id>.engine.log`; null for an id that is not a plain file name. */
export function engineLogPath(modelId:string|undefined,dir=STRATA_ENGINE_LOG_DIR):string|null {
  if(!modelId||/[\\/:]|^\.\.?$/.test(modelId))return null;return path.join(dir,`${modelId}.engine.log`);
}
/** Launch arguments from the text of an engine log: the last "engine started:" line wins. Null when there is none. */
export function parseEngineStartLine(text:string):EngineStartArgs|null {
  let line:string|undefined;for(const l of text.split(/\r?\n/))if(l.includes("engine started:"))line=l;
  if(!line)return null;
  const tok=line.slice(line.indexOf("engine started:")+"engine started:".length).trim().split(/\s+/);
  const arg=(flag:string)=>{const i=tok.lastIndexOf(flag);const v=i>=0?tok[i+1]:undefined;return v!==undefined&&!v.startsWith("--")?v:undefined;};
  const int=(v:string|undefined)=>v!==undefined&&/^\d+$/.test(v)?Number(v):undefined;
  const cache=arg("--expert-cache");
  const out:EngineStartArgs={startLoggedAt:/(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+engine started:/.exec(line)?.[1],startSpec:int(arg("--spec")),startSpecMinP:arg("--spec-min-p"),startExpertCache:cache===undefined?undefined:int(cache)??cache,startMaxContext:int(arg("--max-context")),startKv:arg("--kv"),startDrafting:arg("--draft"),startVramReserveMib:int(arg("--vram-reserve-mib")),startConversationCacheMib:int(arg("--conversation-cache-mib")),startConversationCacheSlots:int(arg("--conversation-cache-slots"))};
  for(const k of Object.keys(out) as (keyof EngineStartArgs)[])if(out[k]===undefined)delete out[k];
  return out;
}
/** Read the engine log and parse its last launch line; a missing or unreadable log yields null and never throws. */
export function parseEngineStartArgs(logPath:string|null):EngineStartArgs|null {
  if(!logPath)return null;try{return parseEngineStartLine(fs.readFileSync(logPath,"utf8"));}catch{return null;}
}

// Provider-free regression for per-call operator mute.
// Run with Node 22.13+ or 24: node scripts/verify-daniel-mute.mjs
// Loads repository source into a temporary directory; replaces only module imports for fake dependencies.
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=fileURLToPath(new URL('../',import.meta.url));
const dir=mkdtempSync(join(tmpdir(),'apex-daniel-mute-'));
const read=(path)=>readFileSync(join(root,path),'utf8');
const write=(name,text)=>writeFileSync(join(dir,name),text,{mode:0o600});
try {
  const core=read('packages/core/src/outbound-call-campaign.ts').replaceAll("from './ai-call-consent.js'","from './ai-call-consent.ts'").replaceAll("from './campaign-followup-email.js'","from './campaign-followup-email.ts'").replaceAll("from './newsroom-calls.js'","from './newsroom-calls.ts'");
  const dialer=read('packages/api-server/src/outbound-call-campaign-dialer.ts').replaceAll("'@workspace/core'","'./test-core.ts'").replaceAll("'./outbound-call-campaign-crm.js'","'./mock-crm.ts'").replaceAll("'./outbound-call-campaign-followup.js'","'./mock-followup.ts'").replaceAll("'./outbound-call-campaign-store.js'","'./mock-store.ts'").replaceAll("'./outbound-call-campaign-brain.js'","'./outbound-call-campaign-brain.ts'").replaceAll("'./outbound-call-campaign-stream.js'","'./outbound-call-campaign-stream.ts'");
  write('candidate.ts',core);write('dialer.ts',dialer.replaceAll("'./outbound-call-campaign-mute.js'","'./outbound-call-campaign-mute.ts'").replaceAll("'./outbound-call-campaign-qa.js'","'./mock-qa.ts'"));
  write('outbound-call-campaign-mute.ts',read('packages/api-server/src/outbound-call-campaign-mute.ts'));
  write('outbound-call-campaign-brain.ts',read('packages/api-server/src/outbound-call-campaign-brain.ts'));
  write('outbound-call-campaign-stream.ts',read('packages/api-server/src/outbound-call-campaign-stream.ts'));
  for (const name of ['ai-call-consent','campaign-followup-email','campaign-amd']) write(name+'.ts',read('packages/core/src/'+name+'.ts'));
  const mocks={
  "test-core.ts": `export * from './candidate.ts'; export * from './campaign-amd.ts'; export {normalizeNanpPhone} from './ai-call-consent.ts'; export function inIntroEmailWindow(){throw Error('Unexpected call');}
`,
  "mock-store.ts": `import {defaultCampaignConfig} from './candidate.ts';
export const config=defaultCampaignConfig({});
config.agent.voiceProvider='telnyx'; config.agent.voiceId='female'; config.agent.helloTimeoutMs=2000; config.agent.pauseMs=600; config.cadence.replyDelayMs=400; config.cadence.endpointSilenceMs=700; config.agent.silenceEndpointMs=500; config.compliance.recordingEnabled=false;
export const lead={id:'synthetic',campaignId:'c',businessName:'Lone Star Plumbing',phoneE164:'+15125550101',mainPhone:'5125550101',websiteUrl:'https://example.invalid',decisionMakerName:'Maria Chen',websiteProblem:'Homepage returns a 404',city:'Austin',state:'TX',attempts:0};
const sessions=new Map();
export async function getSession(id){const r=sessions.get(id);return r?{...r}:null}
export async function getSessionByControlId(id){return [...sessions.values()].find(x=>x.customerCallControlId===id)??null}
export async function getCampaign(id){return {id}}
export function campaignConfig(_){return config}
export async function getLead(id){return id==='synthetic'?lead:null}
export async function insertSession(input){const r={...input,createdAt:new Date(),updatedAt:new Date(),answeredAt:null,firstWordAt:null,helloAt:null,voicemailLeft:false};sessions.set(input.id,r);return {...r}}
export async function updateSession(id,patch){const s=sessions.get(id); if(!s) return null; Object.assign(s,patch);return {...s}}
export const events=[]; export async function appendEvent(campaignId,kind,message,extra={}){events.push({campaignId,kind,message,...extra});}
export async function addDnc(){throw Error('Unexpected DNC write')}
export async function patchLead(){throw Error('Unexpected lead write')}
export async function activeCallCount(){throw Error('Unexpected runner')}
export async function callsInLastHour(){throw Error('Unexpected runner')}
export async function listCampaigns(){throw Error('Unexpected runner')}
export async function nextDialableLeads(){throw Error('Unexpected runner')}
export async function isDnc(){throw Error('Unexpected runner')}
export async function findLeadByPhone(){throw Error('Unexpected inbound call')}

export async function listSessions(){return [...sessions.values()].map(x=>({...x}));}
export async function listTodayRedialSessions(){throw Error('Unexpected runner');}
export async function listLeads(){return [];}
export async function listEvents(){return events;}
export async function campaignFunnel(){return {};}
export async function agentStats(){return [];}

export async function createCampaign(){throw Error('Unexpected store call createCampaign');}
export async function importLeads(){throw Error('Unexpected store call importLeads');}
export async function listDnc(){throw Error('Unexpected store call listDnc');}
export async function reflagLeadsForStates(){throw Error('Unexpected store call reflagLeadsForStates');}
export async function updateCampaign(){throw Error('Unexpected store call updateCampaign');}`,
  "mock-crm.ts": `export async function listUnloggedSessions(){return []}
export async function logCampaignCallFinal(){}
export async function logCampaignCallStart(){}
export async function saveWebsiteContact(){}
`,
  "mock-followup.ts": `export let sends=0; export async function sendCampaignFollowUp(){sends++}
export async function saveCapturedEmail(){throw Error('Unexpected email capture')}
export async function saveEmailDeclined(){}
`,
  "newsroom-calls.ts": `export function timezonesForPhone(){ throw Error("Unexpected timezone call in dialogue test"); }
`,
  "operator-session.ts": `export async function operatorDashboardSessionValid(token){return token==='operator';}`,
  "fake-express.ts": `export function Router(){const stack=[];const router={stack};for(const method of ['get','post','patch'])router[method]=(path,handler)=>stack.push({route:{path,methods:{[method]:true},stack:[{handle:handler}]}});return router;}`,
  "webhook-test.mjs": `
import assert from 'node:assert/strict';
import { mock } from 'node:test';
const tick = async () => { for (let i=0;i<30;i++) await new Promise(r=>setImmediate(r)); };
mock.timers.enable({apis:['setTimeout','setInterval','Date'], now: Date.now()});
const advance = async(ms)=>{
 // Advance in small steps so promises between timers settle.
 for(let left=ms;left>0;){const step=Math.min(50,left);mock.timers.tick(step);left-=step;await tick();}
};
process.env.TELNYX_API_KEY='synthetic';
process.env.TELNYX_CALL_BRIDGE_CONNECTION_ID='synthetic';
process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET='synthetic';
const d=await import('./dialer.ts');
const stream=await import('./outbound-call-campaign-stream.ts');
const {lead,config,getSession,events}=await import('./mock-store.ts');
const brain=await import('./outbound-call-campaign-brain.ts');
let requests=[],nextId=0,delayTts=null,delaySpeak=null;
d.setOutboundCampaignFetchForTests(async(url,opts)=>{
 const path=new URL(String(url)).pathname;
 const body=opts?.body?JSON.parse(opts.body):{};
 requests.push({path,body});
 if(path==='/v2/calls')return Response.json({data:{call_control_id:'synthetic-'+(++nextId)}});
 if(path==='/tts/bytes'){
   if(delayTts) await delayTts.promise;
   return new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'audio/wav'}});
 }
 if(path.endsWith('/actions/speak') && body.payload?.trim() && delaySpeak) await delaySpeak.promise;
 return Response.json({data:{result:'ok'}});
});
globalThis.fetch=async(url)=>{throw new Error('Unexpected external request in test');};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const event=async(s,type,payload={})=>d.handleCampaignWebhook({data:{event_type:type,payload:{call_control_id:s.customerCallControlId,...payload}}});
const trans=(s,text,final=true)=>event(s,'call.transcription',{transcription_data:{transcript:text,is_final:final}});
const output=(s)=>requests.filter(r=>(r.path===\`/v2/calls/\${s.customerCallControlId}/actions/speak\` && r.body.payload?.trim()) || r.path===\`/v2/calls/\${s.customerCallControlId}/actions/playback_start\`);
const forCall=(s,action)=>requests.filter(r=>r.path===\`/v2/calls/\${s.customerCallControlId}/actions/\${action}\`);
const start=async(answer=true)=>{
 const s=await d.placeCampaignCall({campaignId:'c',lead,toNumber:'+15125550102',testCall:true});
 if(answer) await event(s,'call.answered');
 return s;
};
const finish=async(s)=>{await event(s,'call.hangup');await tick();};
let passed=0;
const check=async(name,fn)=>{await fn();passed++;console.log('PASS '+name);};

await check('mute before opening clears silence watchdog, records transcript, and resumes opener',async()=>{
 const s=await start();
 await d.setCallAgentMuted('c',s.id,true);
 await d.setCallAgentMuted('c',s.id,true);
 assert.equal(d.isCallAgentMuted(s.id),true);
 await trans(s,'Good afternoon, this is Maria.',false);
 await trans(s,'Good afternoon, this is Maria.');
 await advance(15000);
 assert.equal(output(s).length,0);
 assert.equal(forCall(s,'hangup').length,0);
 assert.equal(brain.calls.length,0);
 assert.match((await getSession(s.id)).transcript,/Them: Good afternoon, this is Maria/);
 assert.equal(events.filter(e=>e.callId===s.id && e.kind==='agent_muted').length,1);
 await d.setCallAgentMuted('c',s.id,false);
 await advance(600);
 assert.equal(output(s).length,1);
 assert.equal(events.filter(e=>e.callId===s.id && e.kind==='agent_unmuted').length,1);
 await finish(s);
 assert.equal(d.isCallAgentMuted(s.id),false);
});

let speaking;
await check('muting clears streaming audio and discards replies while preserving caller transcript',async()=>{
 config.agent.voiceProvider='cartesia';
 config.agent.spokenName='Daniel';
 config.agent.agentId='RT01';
 process.env.CARTESIA_API_KEY='synthetic';
 process.env.DEEPGRAM_API_KEY='synthetic';
 const sockets=[];
 globalThis.WebSocket=class {
   static OPEN=1;
   constructor(url){this.url=url;this.readyState=1;this.listeners={};sockets.push(this);setTimeout(()=>this.emit('open',{}),0);}
   addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}
   emit(type,ev){for(const fn of this.listeners[type]??[])fn(ev);}
   send(data){
     if(!this.url.includes('cartesia'))return;
     const msg=JSON.parse(data);this.sent=msg;
     setTimeout(()=>this.emit('message',{data:JSON.stringify({type:'chunk',data:Buffer.alloc(8000,0).toString('base64')})}),0);
   }
   close(){this.readyState=3;}
 };
 speaking=await start();
 const frames=[];
 d.attachCampaignMedia(speaking.customerCallControlId,{readyState:1,send:data=>frames.push(JSON.parse(data))});
 stream.markBidirectional(speaking.customerCallControlId);
 await advance(1600);
 assert.ok(frames.some(f=>f.event==='media'),'stream started');
 await d.setCallAgentMuted('c',speaking.id,true);
 assert.equal(frames.at(-1).event,'clear');
 const count=frames.filter(f=>f.event==='media').length;
 const ttsCount=sockets.length;
 await trans(speaking,'I handle the website here and I want to hear about your offer.');
 await advance(12000);
 assert.equal(frames.filter(f=>f.event==='media').length,count);
 assert.equal(sockets.length,ttsCount);
 assert.equal(brain.calls.length,0);
 assert.match((await getSession(speaking.id)).transcript,/Them: I handle the website here/);
 assert.equal(forCall(speaking,'hangup').length,0);

 const other=await start();
 await advance(1600);
 assert.equal(output(other).length,1,'muting one call does not mute another');

 await d.setCallAgentMuted('c',speaking.id,false);
 await finish(other);
 await event(speaking,'call.hangup');
});

await check('in-flight brain reply is discarded and later turns work after unmute',async()=>{
 config.agent.voiceProvider='telnyx';
 delete process.env.CARTESIA_API_KEY;
 delete process.env.DEEPGRAM_API_KEY;
 const s=await start();
 await advance(1600);
 assert.equal(output(s).length,1);
 await event(s,'call.speak.ended',{client_state:output(s)[0].body.client_state});
 const gate=deferred();
 brain.control.gate=gate.promise;
 await trans(s,'Yes I manage the website for this business.');
 await advance(1500);
 assert.ok(brain.calls.length>0,'brain was called');
 await d.setCallAgentMuted('c',s.id,true);
 gate.resolve();brain.control.gate=null;
 await tick();
 assert.equal(output(s).length,1,'late brain reply is not spoken');

 await trans(s,'We are closed on Sundays but open Monday.');
 await tick();
 assert.match((await getSession(s.id)).transcript,/We are closed on Sundays/);
 await d.setCallAgentMuted('c',s.id,false);
 await trans(s,'What kind of website service do you provide?');
 await advance(1500);
 assert.equal(output(s).length,2,'new turn receives a reply after unmute');
 await finish(s);
});

await check('pending caller transcript is saved when muted before the turn fires',async()=>{
 const s=await start();
 await advance(1600);
 await event(s,'call.speak.ended',{client_state:output(s)[0].body.client_state});
 await trans(s,'The owner handles everything related to our website.');
 await d.setCallAgentMuted('c',s.id,true);
 await advance(1500);
 const transcript=(await getSession(s.id)).transcript;
 assert.equal(transcript.split('Them: The owner handles everything').length-1,1);
 assert.equal(output(s).length,1);
 await finish(s);
});

await check('in-flight fallback TTS is discarded',async()=>{
 config.agent.voiceProvider='cartesia';
 process.env.CARTESIA_API_KEY='synthetic';
 delayTts=deferred();
 const s=await start();
 await advance(1600);
 await d.setCallAgentMuted('c',s.id,true);
 delayTts.resolve();delayTts=null;
 await tick();
 assert.equal(output(s).length,0);
 await d.setCallAgentMuted('c',s.id,false);
 await advance(1000);
 assert.equal(output(s).length,1,'deferred opener plays after unmute');
 await finish(s);
 config.agent.voiceProvider='telnyx';
 delete process.env.CARTESIA_API_KEY;
});

await check('playback accepted after mute is stopped again',async()=>{
 delaySpeak=deferred();
 const s=await start();
 await advance(1600);
 assert.equal(output(s).length,1);
 await d.setCallAgentMuted('c',s.id,true);
 const before=forCall(s,'playback_stop').length;
 delaySpeak.resolve();delaySpeak=null;
 await tick();
 assert.equal(forCall(s,'playback_stop').length,before+1);
 await finish(s);
});

await check('voicemail is deferred while muted',async()=>{
 const s=await start();
 await d.setCallAgentMuted('c',s.id,true);
 await event(s,'call.machine.premium.detection.ended',{result:'machine'});
 await event(s,'call.machine.premium.greeting.ended',{result:'beep_detected'});
 await advance(15000);
 assert.equal(output(s).length,0);
 assert.equal((await getSession(s.id)).voicemailLeft,false);
 await d.setCallAgentMuted('c',s.id,false);
 await tick();
 assert.equal(output(s).length,1);
 await finish(s);
});

await check('wrong campaign and ended calls are rejected; ringing mute persists until answer',async()=>{
 const s=await start(false);
 await assert.rejects(d.setCallAgentMuted('other',s.id,true),e=>e.status===404);
 await d.setCallAgentMuted('c',s.id,true);
 await event(s,'call.answered');
 await advance(12000);
 assert.equal(output(s).length,0);
 assert.equal(forCall(s,'hangup').length,0);
 await finish(s);
 await assert.rejects(d.setCallAgentMuted('c',s.id,false),e=>e.status===409);
});

await check('maximum duration still ends a muted call silently',async()=>{
 const previous=config.cadence.maxCallSeconds;
 config.cadence.maxCallSeconds=20;
 const s=await start();
 await d.setCallAgentMuted('c',s.id,true);
 await advance(23000);
 assert.equal(output(s).length,0);
 assert.equal(forCall(s,'hangup').length,1);
 await finish(s);
 config.cadence.maxCallSeconds=previous;
});

await check('operator route enforces authentication, validation, and campaign ownership',async()=>{
 const s=await start();
 const {createOutboundCampaignRouter}=await import('./routes.mjs');
 const router=createOutboundCampaignRouter();
 const call=async(handlerPath,body={},headers={},params={})=>{
   const layer=router.stack.find(l=>l.route?.path===handlerPath && (handlerPath.includes('/mute')?l.route.methods.post:l.route.methods.get));
   assert.ok(layer);
   let status=200,payload;
   const res={status(n){status=n;return this;},json(p){payload=p;return this;}};
   await layer.route.stack[0].handle({body,params:{id:'c',callId:s.id,...params},header:n=>headers[n]},res);
   return {status,payload};
 };
 const path='/:id/calls/:callId/mute';
 assert.equal((await call(path,{muted:true},{Authorization:'Bearer admin'})).status,403);
 assert.equal(d.isCallAgentMuted(s.id),false);
 const auth={'X-Apex-Operator-Session':'operator'};
 assert.equal((await call(path,{muted:'true'},auth)).status,400);
 assert.equal((await call(path,{muted:true},auth,{id:'other'})).status,404);
 assert.equal((await call(path,{muted:true},auth)).status,200);
 const detail=await call('/:id');
 assert.equal(detail.payload.live.find(x=>x.id===s.id).agentMuted,true);
 assert.equal((await call(path,{muted:false},auth)).status,200);
 assert.equal(d.isCallAgentMuted(s.id),false);
 await finish(s);
});
console.log(passed+' mute checks passed.');
process.exit(0);
`,
};
  mocks["mock-qa.ts"]="export function queuePostCallQa(){}\nexport function recordQaTranscriptTurn(){}\nexport function coachAfterTurn(){}\nexport async function waitForCampaignQa(){return false}\nexport async function getCampaignQa(){return {}}\n";
  for(const [name,content] of Object.entries(mocks))write(name,content);
  write('outbound-call-campaign-brain.ts',read('packages/api-server/src/outbound-call-campaign-brain.ts').replace('export async function generateBrainReply','async function unusedGenerateBrainReply')+"\nexport const calls=[];\nexport const control={gate:null};\nexport async function generateBrainReply(input){\n calls.push(input);\n if(control.gate) await control.gate;\n return {reply:'We can help you with your website.',provider:'mock',latencyMs:0};\n}\n");
  write('routes.ts',read('packages/api-server/src/routes/outbound-call-campaigns.ts')
    .replaceAll("'@workspace/core'","'./test-core.ts'")
    .replaceAll("'../operator-session.js'","'./operator-session.ts'")
    .replaceAll("'../outbound-call-campaign-store.js'","'./mock-store.ts'")
    .replaceAll("'../outbound-call-campaign-dialer.js'","'./dialer.ts'")
    .replaceAll("'../outbound-call-campaign-qa.js'","'./mock-qa.ts'")
    .replaceAll("'express'","'./fake-express.ts'"));
  write('routes.mjs',"export * from './routes.ts';");
  // Copy additional core/campaign modules introduced on main, retaining the mocked dependencies.
  const fs=await import('node:fs');
  mocks["test-core.ts"]+="\nexport * from './outbound-call-campaign-helpers.ts';\n";
  write('test-core.ts',mocks["test-core.ts"]);
  let changed=true;
  while(changed){
    changed=false;
    for(const name of fs.readdirSync(dir)){
      if(!(name.endsWith('.ts')||name.endsWith('.mjs')))continue;
      const file=join(dir,name);
      const before=fs.readFileSync(file,'utf8');
      let after=before.replace(/(['"])\.\/([A-Za-z0-9_-]+)\.js\1/g,(all,q,base)=>{
        if(fs.existsSync(join(dir,base+'.ts'))||fs.existsSync(join(dir,base+'.mjs'))||base+'.ts'===name)return q+'./'+base+'.ts'+q;
        for(const folder of ['packages/core/src/','packages/api-server/src/']){
          if(fs.existsSync(join(root,folder,base+'.ts'))){
            write(base+'.ts',read(folder+base+'.ts'));
            return q+'./'+base+'.ts'+q;
          }
        }
        return all;
      });
      if(name!=='test-core.ts' && name!=='mock-store.ts')after=after.replaceAll("'@workspace/core'","'./test-core.ts'");
      if(after!==before){fs.writeFileSync(file,after,{mode:0o600});changed=true;}
    }
  }
  // Never inherit real provider keys, mail, DB, or proxy configuration.
  const result=spawnSync(process.execPath,['--experimental-strip-types','--no-warnings',join(dir,'webhook-test.mjs')],{cwd:dir,stdio:'inherit',env:{PATH:process.env.PATH||''},timeout:30000});
  if(result.status!==0)process.exitCode=result.status??1;
}finally{rmSync(dir,{recursive:true,force:true})}

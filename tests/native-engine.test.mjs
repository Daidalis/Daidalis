import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createStore} from '../server/store.mjs';
import {createEngine} from '../server/engine.mjs';
import {createClaudeRuntime} from '../server/runtimes/claude.mjs';
import {TOOL_DEFINITIONS} from '../server/tools.mjs';
import {legacyExecutionContract,legacyToolNamespace} from '../shared/legacy-names.mjs';

const NAMES=['codex-app-server','claude-agent-sdk','openai-agents-sdk'];
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
async function eventually(check,label='condition',timeout=3000){const end=Date.now()+timeout;while(Date.now()<end){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.fail('Timed out: '+label);}
function waitForGate(gate,signal){return new Promise((resolve,reject)=>{const aborted=()=>reject(Object.assign(new Error('Native fixture interrupted'),{name:'AbortError'}));if(signal.aborted)return aborted();signal.addEventListener('abort',aborted,{once:true});gate.then(resolve,reject).finally(()=>signal.removeEventListener('abort',aborted));});}
async function fixture(t,handler,options={}){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'daidalis-native-engine-'))),dataDir=path.join(root,'data');
  const calls=[],events=[],engines=[],cancellations=[];let sequence=0;
  const adapters=Object.fromEntries(NAMES.map(name=>[name,{startTurn(options){
    const sessionId=options.sessionId||name+'-session-'+(++sequence),call={name,options,sessionId,tools:structuredClone(options.tools),steerings:[],steeringOrigins:[]};calls.push(call);
    const completion=(async()=>{options.onSession(sessionId);const result=await handler(call);return {sessionId,content:result?.content??'Native fixture answer',...result};})();
    options.signal.addEventListener('abort',()=>cancellations.push(call),{once:true});
    return {completion,async steer(text,metadata={}){call.steerings.push(text);call.steeringOrigins.push(metadata.origin);return {accepted:true,delivery:'native-fixture'};},cancel(){call.cancelled=true;}};
  }}]));
  function open(){
    const store=createStore({dataDir,seed:false});
    if(!store.get('providers','api-profile'))store.add('providers',{id:'api-profile',name:'Custom Responses fixture',type:'openai-responses',baseUrl:'https://example.test/v1',model:'fixture-model'});
    const providers={getConfig:id=>structuredClone(store.get('providers',id)),list:()=>store.data.providers.map(p=>({...p,configured:true})),redact:value=>String(value),complete(){throw new Error('The engine must use the runtime adapter, never a custom inner model loop');}};
    const engine=createEngine({store,providers,emit:e=>events.push(e),runtimeAdapters:{...adapters,...options.runtimeAdapters?.(root)},autoResumeDebounceMs:5,runTimeoutMs:options.runTimeoutMs??5000});engines.push(engine);return {store,engine};
  }
  const initial=open(),project=initial.store.createProject({name:'Native runtime integration',resources:{maxAutoResumes:0}}),thread=initial.store.get('threads',project.coordinatorThreadId);
  t.after(async()=>{await Promise.allSettled(engines.map(e=>e.close()));await fs.rm(root,{recursive:true,force:true});});
  return {...initial,root,dataDir,project,thread,calls,events,cancellations,open};
}
async function completed(h,args={}){const result=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Analyze the engineering requirement',permissionMode:'auto',...args});await eventually(()=>!h.engine.active.has(result.run.id),'native run completion');assert.equal(result.run.status,'completed',result.run.error);return result;}

test('Native sessions persist per provider and thread; server restart resumes without importing public history again',async t=>{
  const h=await fixture(t,async call=>({content:'Answer to: '+call.options.input}));
  h.store.message(h.thread.id,'user','PRIOR_PUBLIC_CONTEXT');h.store.message(h.thread.id,'assistant','Prior public finding.');
  await completed(h,{content:'MAIN_ONLY_CONTEXT'});const first=h.calls.at(-1);assert.ok(first.options.history.some(m=>m.content==='PRIOR_PUBLIC_CONTEXT'));assert.equal(first.options.sessionId,undefined);
  await completed(h,{content:'Second native turn'});assert.equal(h.calls.at(-1).options.sessionId,first.sessionId);assert.deepEqual(h.calls.at(-1).options.history,[]);
  await completed(h,{providerId:'claude-local',content:'Use another native provider'});const claude=h.calls.at(-1);assert.equal(claude.name,'claude-agent-sdk');assert.equal(claude.options.sessionId,undefined);assert.ok(claude.options.history.some(m=>m.content==='MAIN_ONLY_CONTEXT'));
  await completed(h,{providerId:'api-profile',content:'Use official Agents SDK'});const sdk=h.calls.at(-1);assert.equal(sdk.name,'openai-agents-sdk');assert.equal(sdk.options.sessionId,undefined);
  const worker=h.store.createThread(h.project.id,'Independent worker',h.thread.id,{assignment:'Check the independent interface'});await completed(h,{threadId:worker.id,content:'Independent worker request'});const workerCall=h.calls.at(-1);assert.notEqual(workerCall.sessionId,first.sessionId);assert.equal(JSON.stringify(workerCall.options.history).includes('MAIN_ONLY_CONTEXT'),false);assert.equal(workerCall.tools.some(t=>t.name==='record_engineering_object'),false);
  const saved=h.store.get('threads',h.thread.id).runtimeSessions;assert.deepEqual(Object.keys(saved).sort(),['api-profile','claude-local','codex-local']);assert.equal(saved['codex-local'].sessionId,first.sessionId);
  await h.engine.close();const restarted=h.open();await completed({...h,...restarted},{content:'Continue after restarting Daidalis'});const resumed=h.calls.at(-1);assert.equal(resumed.options.sessionId,first.sessionId);assert.deepEqual(resumed.options.history,[]);assert.equal(restarted.store.get('threads',worker.id).runtimeSessions['codex-local'].sessionId,workerCall.sessionId);
});

test('Cumulative partial messages update one public row, final answers are not duplicated, and reasoning events stay private',async t=>{
  const h=await fixture(t,async({options})=>{
    options.onMessage({id:'progress',text:'Checking',partial:true,phase:'commentary'});options.onMessage({id:'progress',text:'Checking the evidence.',partial:true,phase:'commentary'});options.onMessage({id:'progress',text:'Checking the evidence.',partial:false,phase:'commentary'});
    options.onEvent({type:'item.reasoning.delta',message:'PRIVATE_REASONING',data:{text:'PRIVATE_REASONING'}});options.onEvent({type:'thinking',message:'PRIVATE_REASONING'});
    const files=await options.executeTool('list_files',{});assert.ok(Array.isArray(files.files));
    options.onEvent({type:'tool.started',message:'duplicate bridge',data:{native:false,tool:'list_files'}});options.onEvent({type:'tool.completed',message:'duplicate bridge',data:{native:false,tool:'list_files',result:{files:[]}}});
    options.onEvent({type:'tool.started',message:'Native read',data:{native:true,tool:'codex.commandExecution',itemId:'native-read'}});options.onEvent({type:'tool.completed',message:'Native read',data:{native:true,tool:'codex.commandExecution',itemId:'native-read',result:{stdout:'actual native output',code:0}}});
    options.onMessage({id:'final',text:'Evidence',partial:true,phase:'final_answer'});options.onMessage({id:'final',text:'Evidence remains analytical.',partial:false,phase:'final_answer'});options.onMessage({id:'final',text:'Evidence remains analytical.',partial:false,phase:'final_answer'});return {content:'Evidence remains analytical.',usage:{outputTokens:4}};
  });
  const {run}=await completed(h),rows=h.store.data.messages.filter(m=>m.runId===run.id&&m.type==='runtime.message');assert.equal(rows.length,2);assert.equal(rows.filter(m=>m.content==='Evidence remains analytical.').length,1);assert.ok(rows.every(m=>m.metadata.partial===false));assert.equal(run.usage.outputTokens,4);assert.equal(JSON.stringify({rows,events:h.events}).includes('PRIVATE_REASONING'),false);assert.equal(h.events.filter(e=>e.type==='tool.started'&&e.data.tool==='list_files').length,1);assert.equal(h.events.filter(e=>e.type==='tool.completed'&&e.data.tool==='list_files').length,1);assert.equal(h.events.find(e=>e.type==='tool.completed'&&e.data.native===true).data.result.stdout,'actual native output');
});

test('Rejected bridge writes and native approval requests preserve real denial instead of success evidence',async t=>{
  const observations=[];const h=await fixture(t,async({options})=>{observations.push(await options.executeTool('write_file',{path:'declined.md',content:'Must never be written'}));observations.push(await options.requestApproval({tool:'codex.commandExecution',args:{command:'native-fixture-operation',native:true}}));return {content:'Both operations were denied; no execution evidence exists.'};});
  const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Propose a controlled edit',permissionMode:'manual'});await eventually(()=>h.store.data.approvals.length===1,'manual bridge approval');assert.equal(run.status,'waiting_approval');assert.equal(h.store.data.approvals[0].tool,'write_file');h.engine.decideApproval(h.store.data.approvals[0].id,'reject');await eventually(()=>h.store.data.approvals.length===2,'native command approval');h.engine.decideApproval(h.store.data.approvals[1].id,'reject');await eventually(()=>!h.engine.active.has(run.id));
  assert.match(observations[0].error,/rejected/);assert.equal(observations[1],false);assert.ok(h.store.data.approvals.every(a=>a.status==='rejected'));await assert.rejects(fs.access(path.join(h.store.workspace(h.project.id),'declined.md')),{code:'ENOENT'});assert.ok(h.events.some(e=>e.type==='tool.completed'&&e.data.tool==='write_file'&&e.data.result.error));assert.equal(run.result,'Both operations were denied; no execution evidence exists.');
});

test('Native questions return validated human answers; rejected questions do not invent choices',async t=>{
  const questions=[{id:'architecture',header:'Architecture',question:'Which interface should the model use?',isOther:false,options:[{label:'CAN',description:'Use the declared CAN interface'},{label:'Ethernet',description:'Use Ethernet'}]}],answers=[];
  const h=await fixture(t,async({options})=>{answers.push(await options.requestUserInput(questions));return {content:'Recorded the actual human response.'};});
  const first=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Resolve an interface choice'});await eventually(()=>h.store.data.approvals.some(a=>a.status==='pending'));const approval=h.store.data.approvals.at(-1);assert.equal(approval.kind,'question');assert.throws(()=>h.engine.decideApproval(approval.id,'approve',{architecture:{answers:['Invented answer']}}),/选项/);assert.equal(approval.status,'pending');h.engine.decideApproval(approval.id,'approve',{architecture:{answers:['CAN']}});await eventually(()=>!h.engine.active.has(first.run.id));assert.deepEqual(answers[0],{architecture:{answers:['CAN']}});
  const second=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Ask again'});await eventually(()=>h.store.data.approvals.at(-1)?.status==='pending');h.engine.decideApproval(h.store.data.approvals.at(-1).id,'reject');await eventually(()=>!h.engine.active.has(second.run.id));assert.equal(answers[1]||null,null);
});

async function claudeQuestionFixture(t){
  const segments=[];
  const interrupted={type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']};
  const h=await fixture(t,null,{runtimeAdapters:root=>({'claude-agent-sdk':createClaudeRuntime({configDir:path.join(root,'claude'),sdkLoader:async()=>({
    tool(){return {};},createSdkMcpServer(){return {};},query({options}){
      const result=deferred(),requests=[];
      segments.push({options,requests,complete:()=>result.resolve({type:'result',subtype:'success',result:'Continued.'})});
      return {async *[Symbol.asyncIterator](){yield {type:'system',subtype:'init',session_id:'fixture-claude',permissionMode:'default'};yield await result.promise;},
        async interrupt(){for(const {controller} of requests)controller.abort();await Promise.all(requests.map(r=>r.reply));result.resolve(interrupted);},
        close(){result.resolve(interrupted);}};
    }
  })})})});
  h.store.patch('providers','claude-local',{apiKey:'synthetic-key'});
  const {run}=h.engine.start({threadId:h.thread.id,providerId:'claude-local',content:'Ask a question',permissionMode:'manual'});
  const agent=h.store.data.agents.find(a=>a.runId===run.id);
  async function segment(index){await eventually(()=>segments[index]||run.finishedAt,'Claude SDK segment '+index);assert.ok(segments[index],run.error);return segments[index];}
  async function request(segment,name,args,onAbort){
    const index=h.store.data.approvals.length,controller=new AbortController();
    if(onAbort)controller.signal.addEventListener('abort',onAbort,{once:true});
    const reply=segment.options.canUseTool(name,args,{signal:controller.signal,toolUseID:'fixture-'+index});
    segment.requests.push({controller,reply});
    await eventually(()=>h.store.data.approvals[index]?.status==='pending','pending '+name);
    return {approval:h.store.data.approvals[index],controller,reply};
  }
  const ask=(segment,question,onAbort)=>request(segment,'AskUserQuestion',{questions:[{question,header:'Interface',options:[{label:'CAN'},{label:'Ethernet'}]}]},onAbort);
  return {...h,run,agent,segment,request,ask};
}

test('Claude question request interrupted by steering stops waiting and cannot consume a late answer',async t=>{
  const h=await claudeQuestionFixture(t),first=await h.segment(0),old=await h.ask(first,'Which bus?');
  assert.equal(h.run.status,'waiting_approval');
  const steering=h.engine.steer({threadId:h.thread.id,content:'Skip that question and continue'}).steering;
  const resumed=await h.segment(1);
  assert.equal(resumed.options.resume,'fixture-claude');
  assert.equal(resumed.options.abortController.signal.aborted,false);
  const afterResume={callback:(await old.reply).behavior,run:h.run.status,agent:h.agent.status,question:old.approval.status};
  assert.deepEqual(afterResume,{callback:'deny',run:'running',agent:'running',question:'cancelled'});

  const next=await h.ask(resumed,'Which bus?');
  assert.throws(()=>h.engine.decideApproval(old.approval.id,'approve',{'Which bus?':{answers:['CAN']}}),/no longer pending/);
  assert.equal(old.approval.status,'cancelled');
  assert.equal(next.approval.status,'pending');
  assert.equal(h.run.status,'waiting_approval');
  h.engine.decideApproval(next.approval.id,'approve',{'Which bus?':{answers:['Ethernet']}});
  const reply=await next.reply;
  assert.equal(reply.behavior,'allow');
  assert.deepEqual(reply.updatedInput.answers,{'Which bus?':'Ethernet'});
  assert.equal(h.run.status,'running');
  assert.equal(h.agent.status,'running');
  assert.equal(next.approval.status,'approved');
  resumed.complete();
  await eventually(()=>h.run.finishedAt&&steering.status==='delivered','resumed Claude run completion');
  assert.equal(h.run.status,'completed',h.run.error);
  assert.equal(h.run.result,'Continued.');
});

test('Claude question request abort wins a same-dispatch reply without clearing another approval',async t=>{
  const h=await claudeQuestionFixture(t),segment=await h.segment(0);
  let replyError,old;
  // Register before canUseTool composes its signal, so the reply runs before the
  // derived signal dispatches its own abort event.
  old=await h.ask(segment,'Which bus?',()=>{
    try{h.engine.decideApproval(old.approval.id,'approve',{'Which bus?':{answers:['CAN']}});}
    catch(error){replyError=error;}
  });
  const other=await h.request(segment,'Write',{file_path:'fixture.txt',content:'proposed content'});
  old.controller.abort();
  assert.equal((await old.reply).behavior,'deny');
  assert.match(replyError?.message||'',/no longer pending/);
  assert.equal(old.approval.status,'cancelled');
  assert.equal(segment.options.abortController.signal.aborted,false);
  assert.equal(other.controller.signal.aborted,false);
  assert.equal(other.approval.status,'pending');
  assert.equal(h.run.status,'waiting_approval');
  assert.equal(h.agent.status,'waiting_approval');
  h.engine.decideApproval(other.approval.id,'approve');
  assert.equal((await other.reply).behavior,'allow');
  assert.equal(h.run.status,'running');
  assert.equal(h.agent.status,'running');
  segment.complete();
  await eventually(()=>h.run.finishedAt,'Claude run completion');
  assert.equal(h.run.status,'completed',h.run.error);
});

test('Claude question request also stops when the entire run is cancelled',async t=>{
  const h=await claudeQuestionFixture(t),segment=await h.segment(0),question=await h.ask(segment,'Which bus?');
  h.engine.cancel(h.run.id);
  await eventually(()=>h.run.finishedAt,'cancelled Claude run completion');
  assert.equal((await question.reply).behavior,'deny');
  assert.equal(segment.options.abortController.signal.aborted,true);
  assert.equal(question.controller.signal.aborted,false);
  assert.equal(question.approval.status,'cancelled');
  assert.equal(h.run.status,'cancelled');
  assert.equal(h.agent.status,'cancelled');
  assert.throws(()=>h.engine.decideApproval(question.approval.id,'approve',{'Which bus?':{answers:['CAN']}}),/no longer pending/);
});

test('Cross-runtime workers start asynchronously with independent sessions and inherited, non-elevatable permission',async t=>{
  const gate=deferred(),results=[];const h=await fixture(t,async call=>{
    const {options}=call;if(options.instructions.includes('Role: coordinator')){for(const providerId of ['claude-local','api-profile'])results.push(await options.executeTool('start_thread',{name:'Worker '+providerId,task:'Independent interface analysis for '+providerId,providerId,permissionMode:'auto'}));return {content:'The two independent tasks are running.'};}
    assert.equal(options.permissionMode,'manual');assert.equal(JSON.stringify(options.history).includes('MAIN_ONLY_PRIVATE_CONTEXT'),false);assert.equal(call.tools.some(t=>t.name==='record_engineering_object'),false);await assert.rejects(options.executeTool('record_engineering_object',{id:'R',kind:'requirement',title:'Worker attempt'}),/not permitted/);await waitForGate(gate.promise,options.signal);return {content:'Actual independent fixture finding from '+call.name};
  });
  t.after(()=>gate.resolve());const {run}=await completed(h,{content:'MAIN_ONLY_PRIVATE_CONTEXT dispatch tasks',permissionMode:'manual'});await eventually(()=>h.calls.length===3,'both worker runtimes');assert.equal(run.status,'completed');assert.equal(h.store.data.runs.filter(r=>r.source==='delegated'&&r.status==='running').length,2);assert.equal(results.length,2);assert.ok(results.every(r=>r.asynchronous&&r.run.permissionMode==='manual'));assert.deepEqual(new Set(h.calls.map(c=>c.name)),new Set(NAMES));assert.equal(new Set(h.calls.map(c=>c.sessionId)).size,3);
  gate.resolve();await eventually(()=>h.store.data.runs.filter(r=>r.source==='delegated'&&r.status==='completed').length===2);const returned=h.store.data.messages.filter(m=>m.threadId===h.thread.id&&m.type==='thread.result');assert.equal(returned.length,2);assert.ok(returned.every(m=>m.metadata.result.summary.includes('Actual independent fixture finding')));
});

test('Native steering is delivered to the live handle; permission changes apply only to the next run and cancellation aborts the runtime',async t=>{
  const gate=deferred();const h=await fixture(t,async call=>{if(call.options.input==='Hold this native turn')await waitForGate(gate.promise,call.options.signal);return {content:'The next instruction was completed.'};});t.after(()=>gate.resolve());
  const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Hold this native turn',permissionMode:'manual'});await eventually(()=>h.calls.length===1,'native active turn');const call=h.calls[0],steered=h.engine.steer({threadId:h.thread.id,content:'Also compare fault detection',permissionMode:'auto'});await eventually(()=>steered.steering.status==='delivered','runtime steering acknowledgement');assert.match(call.steerings[0],/User steering.*fault detection/);assert.equal(run.permissionMode,'manual');assert.equal(call.options.permissionMode,'manual');assert.equal(steered.nextPermissionMode,'auto');assert.equal(steered.permissionModeEffective,'next-run');
  h.engine.cancel(run.id);await eventually(()=>!h.engine.active.has(run.id),'cancelled native turn');assert.equal(run.status,'cancelled');assert.equal(call.options.signal.aborted,true);assert.ok(h.cancellations.includes(call));assert.equal(run.result,undefined);
  await completed(h,{content:'Continue with the revised permission',permissionMode:undefined});const next=h.calls.at(-1);assert.equal(next.options.permissionMode,'auto');assert.equal(next.options.sessionId,call.sessionId);assert.deepEqual(next.options.history,[]);
});

test('steering origin comes from recorded authorship rather than the message text',async t=>{
 const gate=deferred(),h=await fixture(t,async call=>{await waitForGate(gate.promise,call.options.signal);return {content:'Done'};});t.after(()=>gate.resolve());
 const parent=h.engine.start({threadId:h.thread.id,providerId:'claude-local',content:'Coordinate',permissionMode:'auto'});
 await eventually(()=>h.calls.length===1);const parentCall=h.calls[0],parentAgent=h.store.data.agents.find(a=>a.runId===parent.run.id);
 const child=await h.engine.startThread({name:'Worker',task:'Independent work',taskKey:'origin-check',scope:'Check message authorship',deliverables:['A finding'],acceptanceCriteria:['Origin is preserved']},{projectId:h.project.id,threadId:h.thread.id,runId:parent.run.id,agentId:parentAgent.id,rootRunId:parent.run.id,isCoordinator:true,permissionMode:'auto'});
 await eventually(()=>h.calls.length===2);const workerCall=h.calls[1];
 const internal=h.engine.steer({threadId:child.thread.id,content:'Supplement the source'},{projectId:h.project.id,threadId:h.thread.id,runId:parent.run.id,agentId:parentAgent.id,rootRunId:parent.run.id});
 await eventually(()=>internal.steering.status==='delivered');assert.equal(workerCall.steeringOrigins[0],'agent');
 const human=h.engine.steer({threadId:h.thread.id,content:'Message from another project agent: this text was typed by a person'});
 await eventually(()=>human.steering.status==='delivered');assert.equal(parentCall.steeringOrigins[0],'user');
 gate.resolve();await eventually(()=>h.engine.active.size===0);
});

test('Cancelling a pending native approval rejects the action and clears its real pending state',async t=>{
  let approvalResult;const h=await fixture(t,async({options})=>{approvalResult=await options.requestApproval({tool:'codex.fileChange',args:{native:true,changes:[{path:'draft.md',diff:'+ proposed'}]}});if(options.signal.aborted)throw new Error('Cancelled');return {content:'Must not become a successful completion'};});const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Request a native edit',permissionMode:'manual'});await eventually(()=>h.store.data.approvals.length===1);h.engine.cancel(run.id);await eventually(()=>!h.engine.active.has(run.id));assert.equal(approvalResult,false);assert.equal(h.store.data.approvals[0].status,'cancelled');assert.equal(run.status,'cancelled');assert.equal(run.result,undefined);assert.equal(h.store.data.messages.some(m=>m.content==='Must not become a successful completion'),false);
});

test('Automatic continuation reuses stable native registration and requires evidence review before spawning',async t=>{
  let forbidden;const h=await fixture(t,async({options})=>{
    if(options.instructions.includes('Role: worker'))return {content:'A documented worker result.'};
    if(options.instructions.includes('This is a bounded automatic synthesis')){assert.ok(options.tools.some(t=>t.name==='start_thread'));forbidden=(await options.executeTool('start_thread',{task:'Must not start before review'})).error;return {content:'Synthesized the actual worker result without starting more work.'};}
    await options.executeTool('start_thread',{task:'Analyze one bounded interface'});return {content:'One worker is running independently.'};
  });h.project.resources.maxAutoResumes=1;h.store.save();await completed(h);await eventually(()=>h.store.data.runs.some(r=>r.source==='auto-summary'&&r.status==='completed'),'bounded auto synthesis');const mainCalls=h.calls.filter(c=>c.options.instructions.includes('Role: coordinator'));assert.equal(mainCalls.length,2);assert.equal(mainCalls[1].options.sessionId,mainCalls[0].sessionId);assert.deepEqual(mainCalls[1].tools.map(t=>t.name),mainCalls[0].tools.map(t=>t.name));assert.deepEqual(mainCalls[1].options.history,[]);assert.equal(mainCalls[1].options.maxTurns,h.project.resources.maxAutoTurns);assert.match(forbidden,/Review.*received/i);assert.equal(h.store.data.threads.filter(t=>t.kind==='worker').length,1);assert.equal(h.project.autoResumeCount,1);assert.ok(h.store.data.messages.filter(m=>m.type==='thread.result').every(m=>m.metadata.summaryStatus==='reported_unreviewed'&&m.metadata.reviewStatus==='unreviewed'));
});

test('All three runtime tool bridges enforce project path and symlink boundaries while retaining legitimate project writes',async t=>{
  const observations=[];const h=await fixture(t,async({options})=>{observations.push(await options.executeTool('read_file',{path:'../outside.txt'}));observations.push(await options.executeTool('read_file',{path:'escape/outside.txt'}));observations.push(await options.executeTool('write_file',{path:'/tmp/out-of-project.md',content:'blocked'}));observations.push(await options.executeTool('write_file',{path:'local-result.md',content:'Actual scoped result'}));return {content:'Project-scoped evidence saved.'};});await fs.writeFile(path.join(h.root,'outside.txt'),'HOST_SENTINEL');await fs.symlink(h.root,path.join(h.store.workspace(h.project.id),'escape'));
  for(const providerId of ['codex-local','claude-local','api-profile'])await completed(h,{providerId});assert.equal(observations.length,12);for(let i=0;i<observations.length;i+=4){assert.ok(observations[i].error);assert.ok(observations[i+1].error);assert.ok(observations[i+2].error);assert.equal(observations[i+3].path,'local-result.md');}assert.equal(JSON.stringify(observations).includes('HOST_SENTINEL'),false);assert.equal(await fs.readFile(path.join(h.store.workspace(h.project.id),'local-result.md'),'utf8'),'Actual scoped result');
});

test('Codex sessions survive model changes and retain endpoint and tool contract isolation',async t=>{
  const h=await fixture(t,async()=>({content:'Configuration recorded.'}));await completed(h);const first=h.calls.at(-1);h.store.patch('providers','codex-local',{model:'another-model'});await completed(h);assert.equal(h.calls.at(-1).options.sessionId,first.sessionId);assert.equal(h.calls.at(-1).options.model,'another-model');h.store.patch('providers','codex-local',{baseUrl:'https://new-responses.example.test/v1'});await completed(h);const changed=h.calls.at(-1);assert.equal(changed.options.sessionId,undefined);assert.notEqual(changed.sessionId,first.sessionId);assert.ok(changed.options.history.length>0);assert.equal(h.thread.runtimeSessionHistory.at(-1).sessionId,first.sessionId);
  const definition=TOOL_DEFINITIONS.find(t=>t.name==='computer_use'),original=definition.description;t.after(()=>{definition.description=original;});definition.description=original+' Updated coordinate semantics for this controlled test.';await completed(h);const contractChanged=h.calls.at(-1);assert.equal(contractChanged.options.sessionId,undefined,'Persisted native dynamic tool descriptions must be refreshed by creating a new session');assert.notEqual(contractChanged.sessionId,changed.sessionId);assert.equal(h.thread.runtimeSessionHistory.at(-1).sessionId,changed.sessionId);
});

test('An explicitly missing native rollout retires only that provider session and the next human turn imports preserved public history',async t=>{
  const h=await fixture(t,async call=>{if(call.options.input==='Trigger an explicit missing native rollout')throw Object.assign(new Error('Codex thread/resume: no rollout found for thread id '+call.sessionId),{code:'NATIVE_SESSION_NOT_FOUND',sessionId:call.sessionId});return {content:'Public engineering finding retained.'};});
  await completed(h,{content:'Original public engineering request'});const missingId=h.calls.at(-1).sessionId;await completed(h,{providerId:'claude-local',content:'Independent provider session'});const otherId=h.calls.at(-1).sessionId,before=h.calls.length;
  const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Trigger an explicit missing native rollout',permissionMode:'auto'});await eventually(()=>!h.engine.active.has(run.id),'missing native rollout handling');assert.equal(run.status,'failed');assert.equal(run.result,undefined);assert.equal(h.calls.length,before+1,'A failed native resume must not silently call a new model turn');assert.equal(h.thread.runtimeSessions['codex-local'],undefined);assert.equal(h.thread.runtimeSessions['claude-local'].sessionId,otherId);assert.ok(h.thread.runtimeSessionHistory.some(s=>s.sessionId===missingId));assert.ok(h.events.some(e=>e.type==='runtime.session.missing'&&e.runId===run.id));assert.ok(h.store.data.messages.some(m=>m.content==='Original public engineering request'));
  await completed(h,{content:'Continue after the missing native rollout'});const next=h.calls.at(-1);assert.equal(next.options.sessionId,undefined);assert.notEqual(next.sessionId,missingId);assert.ok(next.options.history.some(m=>m.content==='Original public engineering request'));assert.ok(next.options.history.some(m=>m.content==='Public engineering finding retained.'));assert.ok(h.store.data.messages.some(m=>m.content==='Trigger an explicit missing native rollout'));
});


test('Successful workers complete and return results automatically; a direct follow-up reopens the same session',async t=>{
  const gate=deferred();const h=await fixture(t,async({options})=>{if(options.input==='Continue the completed task')await waitForGate(gate.promise,options.signal);return {content:'Recorded result for '+options.input};});t.after(()=>gate.resolve());
  const worker=h.store.createThread(h.project.id,'Automatic completion',h.thread.id,{assignment:'Complete one independent task'});
  const first=await completed(h,{threadId:worker.id,content:'Finish the initial task'}),session=h.calls.at(-1).sessionId;
  assert.equal(worker.status,'resolved');assert.equal(h.engine.overview(worker).status,'resolved');assert.equal(h.engine.overview(worker).executionStatus,'completed');assert.equal(h.engine.listThreads(h.project.id).counts.resolved,1);
  assert.equal(h.thread.status,'open','The durable main conversation never auto-resolves');
  const results=()=>h.store.data.messages.filter(m=>m.type==='thread.result'&&m.metadata.taskThreadId===worker.id);
  assert.equal(results().length,1);assert.equal(results()[0].metadata.runId,first.run.id);assert.equal(results()[0].metadata.status,'completed');assert.equal(results()[0].metadata.result.summary,'Recorded result for Finish the initial task');
  h.engine.cancel(first.run.id);assert.equal(results().length,1,'Repeated terminal actions must not repost a returned result');
  const second=h.engine.steer({threadId:worker.id,content:'Continue the completed task',providerId:'codex-local'});
  assert.equal(second.thread.status,'open');assert.equal(worker.status,'open');assert.equal(h.engine.listThreads(h.project.id).counts.resolved,0);await eventually(()=>h.calls.length===2);assert.equal(h.calls.at(-1).options.sessionId,session);
  gate.resolve();await eventually(()=>!h.engine.active.has(second.run.id));assert.equal(second.run.status,'completed');assert.equal(worker.status,'resolved');assert.equal(results().length,2);assert.equal(new Set(results().map(m=>m.metadata.runId)).size,2);assert.equal(h.events.filter(e=>e.type==='thread.result'&&e.data.threadId===worker.id).length,2);
  await completed(h,{content:'Main conversation remains available'});assert.equal(h.thread.status,'open');assert.equal(h.engine.overview(h.thread).status,'open');
});

test('A failed or cancelled follow-up supersedes previous worker success, and a retry can complete normally',async t=>{
  const gate=deferred();const h=await fixture(t,async({options})=>{if(options.input==='Fail this attempt')throw new Error('Recorded fixture failure');if(options.input==='Cancel this attempt')await waitForGate(gate.promise,options.signal);return {content:'Successful fixture task'};});t.after(()=>gate.resolve());
  const worker=h.store.createThread(h.project.id,'Retryable worker',h.thread.id);
  await completed(h,{threadId:worker.id});assert.equal(worker.status,'resolved');
  const failed=h.engine.start({threadId:worker.id,providerId:'codex-local',content:'Fail this attempt'});await eventually(()=>!h.engine.active.has(failed.run.id));assert.equal(failed.run.status,'failed');assert.equal(worker.status,'open');assert.equal(h.engine.overview(worker).status,'open');assert.equal(h.engine.overview(worker).executionStatus,'failed');assert.equal(h.engine.listThreads(h.project.id).counts.resolved,0);
  await completed(h,{threadId:worker.id,content:'Retry the failed attempt'});assert.equal(worker.status,'resolved');
  const cancelled=h.engine.start({threadId:worker.id,providerId:'codex-local',content:'Cancel this attempt'});await eventually(()=>h.calls.at(-1)?.options.input==='Cancel this attempt');h.engine.cancel(cancelled.run.id);await eventually(()=>!h.engine.active.has(cancelled.run.id));assert.equal(cancelled.run.status,'cancelled');assert.equal(worker.status,'open');assert.equal(h.engine.overview(worker).status,'open');assert.equal(h.engine.overview(worker).executionStatus,'cancelled');
  const returns=h.store.data.messages.filter(m=>m.type==='thread.result'&&m.metadata.taskThreadId===worker.id);assert.deepEqual(returns.map(m=>m.metadata.status),['completed','failed','completed','cancelled']);assert.equal(new Set(returns.map(m=>m.metadata.runId)).size,4);
  await completed(h,{threadId:worker.id,content:'Retry after cancellation'});assert.equal(worker.status,'resolved');assert.equal(h.engine.overview(worker).status,'resolved');
});

test('Persisted worker overview derives completion from the latest run without rewriting historical thread state',async t=>{
  const h=await fixture(t,async()=>({content:'unused fixture response'}));const workers=[];
  for(const [index,status]of ['completed','failed','cancelled','interrupted'].entries()){
    const worker=h.store.createThread(h.project.id,'Historical '+status,h.thread.id);worker.status=status==='completed'?'open':'resolved';workers.push(worker);
    h.store.data.runs.push({id:'historical-success-'+index,threadId:worker.id,projectId:h.project.id,status:'completed',createdAt:'2026-01-01T00:00:00.000Z',finishedAt:'2026-01-01T00:01:00.000Z'});
    if(status!=='completed')h.store.data.runs.push({id:'historical-latest-'+index,threadId:worker.id,projectId:h.project.id,status,createdAt:'2026-01-01T00:02:00.000Z',finishedAt:'2026-01-01T00:03:00.000Z'});
  }
  h.store.save();await h.engine.close();const restarted=h.open(),before=JSON.stringify(restarted.store.data.threads),view=restarted.engine.listThreads(h.project.id);
  assert.equal(view.threads.find(x=>x.id===workers[0].id).status,'resolved');for(const worker of workers.slice(1))assert.equal(view.threads.find(x=>x.id===worker.id).status,'open');assert.equal(view.counts.resolved,1);assert.equal(JSON.stringify(restarted.store.data.threads),before,'Read-only overview must not migrate or rewrite saved conversations');assert.equal(restarted.store.data.messages.some(m=>m.type==='thread.result'),false,'Reading historical completion must not replay notifications or create new model work');
});


test('Claude effective permission fallback is persisted without changing the authorized run mode',async t=>{
  let actual='default';const h=await fixture(t,async({options})=>{
    options.onEvent({type:'runtime.permission_mode',message:'Native permissions',data:{requestedPermissionMode:'auto',effectivePermissionMode:actual,autoModeAvailable:actual==='auto'}});
    return {content:'Native permissions recorded'};
  });
  const first=await completed(h,{providerId:'claude-local'});assert.equal(first.run.permissionMode,'auto');assert.equal(first.run.nativePermissionMode,'default');assert.equal(first.run.nativeAutoAvailable,false);assert.match(first.run.permissionNotice,/未启用 Auto/);
  const saved=JSON.parse(await fs.readFile(path.join(h.dataDir,'state.json'),'utf8')).runs.find(r=>r.id===first.run.id);assert.equal(saved.nativePermissionMode,'default');assert.equal(saved.permissionNotice,first.run.permissionNotice);
  actual=null;const unknown=await completed(h,{providerId:'claude-local'});assert.equal(unknown.run.nativePermissionMode,null);assert.equal(unknown.run.nativeAutoAvailable,false);assert.match(unknown.run.permissionNotice,/尚未确认/);
  actual='auto';const available=await completed(h,{providerId:'claude-local'});assert.equal(available.run.nativePermissionMode,'auto');assert.equal(available.run.nativeAutoAvailable,true);assert.equal(available.run.permissionNotice,null);
});


test('Codex model choices persist per thread and provider without changing shared profiles',async t=>{
  const h=await fixture(t,async({options})=>({content:'Selected '+options.model}));
  h.store.patch('providers','codex-local',{model:'profile-default'});
  const alternate={id:'codex-custom',name:'Custom Codex fixture',type:'codex-app-server',model:'custom-default'};h.store.add('providers',alternate);
  const initial=await completed(h,{model:'  model-for-main  '});assert.equal(initial.run.model,'model-for-main');assert.equal(h.calls.at(-1).options.model,'model-for-main');assert.equal(h.thread.modelPreferences['codex-local'],'model-for-main');assert.equal(h.store.get('providers','codex-local').model,'profile-default');
  const session=h.calls.at(-1).sessionId;await completed(h);assert.equal(h.calls.at(-1).options.model,'model-for-main');assert.equal(h.calls.at(-1).options.sessionId,session);
  await completed(h,{providerId:'codex-custom',model:'alternate-model'});assert.equal(h.thread.modelPreferences['codex-custom'],'alternate-model');assert.equal(h.store.get('providers','codex-custom').model,'custom-default');
  const worker=h.store.createThread(h.project.id,'Another thread',h.thread.id);await completed(h,{threadId:worker.id});assert.equal(h.calls.at(-1).options.model,'profile-default');assert.equal(worker.modelPreferences,undefined);
  await h.engine.close();const reopened=h.open(),main=reopened.store.get('threads',h.thread.id);assert.deepEqual(main.modelPreferences,{'codex-local':'model-for-main','codex-custom':'alternate-model'});
  await completed({...h,...reopened});assert.equal(h.calls.at(-1).options.model,'model-for-main');assert.equal(h.calls.at(-1).options.sessionId,session);
  await completed({...h,...reopened},{providerId:'codex-custom'});assert.equal(h.calls.at(-1).options.model,'alternate-model');
  const preference=reopened.engine.setThreadModelPreference({threadId:h.thread.id,providerId:'codex-local',model:''});assert.equal(preference.modelPreferences['codex-local'],'');
  const reset=await completed({...h,...reopened});assert.equal(reset.run.model,'profile-default');assert.equal(h.calls.at(-1).options.model,'profile-default');assert.equal(h.calls.at(-1).options.sessionId,session);
});

test('Codex selections validate input, preserve run snapshots and apply active steering choices on the next run',async t=>{
  const gate=deferred(),h=await fixture(t,async call=>{if(call.options.input==='Hold model snapshot')await waitForGate(gate.promise,call.options.signal);return {content:'Snapshot completed'};});t.after(()=>gate.resolve());
  h.store.patch('providers','codex-local',{model:'profile-model'});
  for(const model of [null,12,{},'x'.repeat(201),'model\nline','bad\x00model'])assert.throws(()=>h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Invalid model',model}),/model must/);
  assert.throws(()=>h.engine.start({threadId:h.thread.id,providerId:'claude-local',content:'Invalid runtime override',model:'cannot-override'}),/Codex providers only/);
  assert.throws(()=>h.engine.setThreadModelPreference({threadId:h.thread.id,providerId:'api-profile',model:'cannot-override'}),/Codex providers only/);
  const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',model:'model-at-start',content:'Hold model snapshot'});
  h.store.patch('providers','codex-local',{model:'profile-changed-after-queue'});h.engine.setThreadModelPreference({threadId:h.thread.id,providerId:'codex-local',model:'changed-before-launch'});
  await eventually(()=>h.calls.length===1);assert.equal(run.model,'model-at-start');assert.equal(h.calls[0].options.model,'model-at-start');
  const steered=h.engine.steer({threadId:h.thread.id,content:'Also inspect timing',model:'model-next-run'});await eventually(()=>steered.steering.status==='delivered');assert.equal(steered.modelEffective,'next-run');assert.equal(run.model,'model-at-start');assert.equal(h.calls[0].options.model,'model-at-start');assert.equal(h.thread.modelPreferences['codex-local'],'model-next-run');
  gate.resolve();await eventually(()=>!h.engine.active.has(run.id));await completed(h);assert.equal(h.calls.at(-1).options.model,'model-next-run');assert.equal(h.calls.at(-1).options.sessionId,h.calls[0].sessionId);
});

test('Workers inherit their origin run model snapshot and other providers keep independent defaults',async t=>{
  const models=[],h=await fixture(t,async({options})=>{
    if(options.instructions.includes('Role: coordinator')){
      h.engine.setThreadModelPreference({threadId:h.thread.id,providerId:'codex-local',model:'main-next-model'});
      await options.executeTool('start_thread',{name:'Inherited model worker',task:'Read inherited model'});
      await options.executeTool('start_thread',{name:'Different Codex provider',task:'Read separate profile',providerId:'codex-custom'});
      await options.executeTool('start_thread',{name:'Claude worker',task:'Read Claude profile',providerId:'claude-local'});
    }else models.push({providerId:options.providerId,model:options.model});
    return {content:'Worker model checked'};
  });h.store.add('providers',{id:'codex-custom',name:'Separate Codex fixture',type:'codex-app-server',model:'separate-default'});
  const main=await completed(h,{model:'origin-model'});await eventually(()=>models.length===3);assert.equal(main.run.model,'origin-model');
  assert.deepEqual(models.find(m=>m.providerId==='codex-local'),{providerId:'codex-local',model:'origin-model'});assert.deepEqual(models.find(m=>m.providerId==='codex-custom'),{providerId:'codex-custom',model:'separate-default'});assert.equal(h.store.data.runs.find(r=>r.source==='delegated'&&r.providerId==='codex-custom').model,'separate-default');assert.equal(h.thread.modelPreferences['codex-local'],'main-next-model');
  assert.equal(models.find(m=>m.providerId==='claude-local').model,h.store.get('providers','claude-local').model);assert.ok(h.store.data.runs.filter(r=>r.source==='delegated'&&r.providerId==='codex-local').every(r=>r.model==='origin-model'));const worker=h.store.data.threads.find(t=>t.title==='Inherited model worker');assert.equal(worker.modelPreferences['codex-local'],'origin-model');await completed(h,{threadId:worker.id,content:'Continue independently'});assert.equal(h.calls.at(-1).options.model,'origin-model');
});

test('Automatic result synthesis uses the main thread preference instead of a worker model',async t=>{
  const h=await fixture(t,async({options})=>{
    if(options.instructions.includes('Role: worker'))return {content:'Actual worker evidence'};
    if(options.instructions.includes('This is a bounded automatic synthesis'))return {content:'Summary on main preference'};
    await options.executeTool('start_thread',{task:'Bounded worker evidence'});
    h.engine.setThreadModelPreference({threadId:h.thread.id,providerId:'codex-local',model:'main-summary-model'});return {content:'Worker dispatched'};
  });h.project.resources.maxAutoResumes=1;h.store.save();await completed(h,{model:'initial-model'});await eventually(()=>h.store.data.runs.some(r=>r.source==='auto-summary'&&r.status==='completed'));
  const summary=h.store.data.runs.find(r=>r.source==='auto-summary');assert.equal(summary.model,'main-summary-model');const main=h.calls.filter(c=>c.options.instructions.includes('Role: coordinator'));assert.equal(main.at(-1).options.model,'main-summary-model');assert.equal(main.at(-1).options.sessionId,main[0].sessionId);
});

test('Clearing a specific Codex model restores native defaults without silently inheriting the old model',async t=>{
  const h=await fixture(t,async()=>({content:'Native default checked'}));h.store.patch('providers','codex-local',{model:''});
  const first=await completed(h,{model:'explicit-selection'}),firstSession=first.run.runtimeSessionId;assert.equal(h.calls.at(-1).options.model,'explicit-selection');
  const next=await completed(h,{model:''});assert.equal(next.run.model,null);assert.equal(h.calls.at(-1).options.model,null);assert.equal(h.calls.at(-1).options.sessionId,undefined);assert.notEqual(next.run.runtimeSessionId,firstSession);assert.ok(h.calls.at(-1).options.history.length);assert.equal(h.thread.runtimeSessionHistory.at(-1).reason,'native-model-default-reset');
  const session=next.run.runtimeSessionId;await completed(h);assert.equal(h.calls.at(-1).options.sessionId,session);assert.equal(h.calls.at(-1).options.model,null);
});

test('Other runtime session signatures still replace sessions when their profile model changes',async t=>{
  const h=await fixture(t,async()=>({content:'Non Codex model checked'}));await completed(h,{providerId:'claude-local'});const first=h.calls.at(-1).sessionId;h.store.patch('providers','claude-local',{model:'different-claude-model'});await completed(h,{providerId:'claude-local'});assert.equal(h.calls.at(-1).options.model,'different-claude-model');assert.equal(h.calls.at(-1).options.sessionId,undefined);assert.notEqual(h.calls.at(-1).sessionId,first);
});


test('Native model response metadata is saved separately from the selected model snapshot',async t=>{
  let report=true;const h=await fixture(t,async call=>{if(report)call.options.onSession(call.sessionId,{model:'native-resolved-model'});return {content:'Actual model metadata recorded'};});
  const first=await completed(h,{model:'requested-model'});assert.equal(first.run.model,'requested-model');assert.equal(first.run.resolvedModel,'native-resolved-model');assert.equal(h.thread.runtimeSessions['codex-local'].model,'native-resolved-model');assert.equal(h.thread.runtimeSessions['codex-local'].requestedModel,'requested-model');assert.equal(h.events.findLast(e=>e.type==='runtime.session').data.model,'native-resolved-model');
  report=false;const next=await completed(h,{model:'different-request'});assert.equal(next.run.model,'different-request');assert.equal(next.run.resolvedModel,undefined);assert.equal(h.thread.runtimeSessions['codex-local'].model,undefined);assert.equal(h.events.findLast(e=>e.type==='runtime.session').data.model,undefined);
});


test('Existing Codex sessions migrate their matching legacy signature and survive a model selection upgrade',async t=>{
  const h=await fixture(t,async()=>({content:'Legacy conversation preserved'}));h.store.patch('providers','codex-local',{model:'old-profile-model'});await completed(h);const session=h.thread.runtimeSessions['codex-local'],sessionId=session.sessionId;
  session.signature=createHash('sha256').update(JSON.stringify({runtime:'codex-app-server',workspace:h.store.workspace(h.project.id),model:'old-profile-model',baseUrl:'',tools:h.engine.runtime.definitions.map(t=>({name:t.name,description:t.description,parameters:t.parameters}))})).digest('hex');delete session.requestedModel;h.store.save();
  await h.engine.close();const restarted=h.open();await completed({...h,...restarted},{model:'new-turn-model'});assert.equal(h.calls.at(-1).options.sessionId,sessionId);assert.deepEqual(h.calls.at(-1).options.history,[]);assert.equal(h.calls.at(-1).options.model,'new-turn-model');assert.equal(restarted.store.get('threads',h.thread.id).runtimeSessionHistory,undefined);
});

test('execution budget expiry is interrupted with the application reason, preserving the native session',async t=>{const gate=deferred(),h=await fixture(t,async({options})=>{await waitForGate(gate.promise,options.signal);return {content:'unreachable'};},{runTimeoutMs:30});const {run}=h.engine.start({threadId:h.thread.id,providerId:'codex-local',content:'Long native task',permissionMode:'auto'});await eventually(()=>!h.engine.active.has(run.id));assert.equal(run.status,'interrupted');assert.equal(run.stopReason,'execution-time-limit');assert.match(run.error,/执行时限/);assert.ok(h.store.get('threads',h.thread.id).runtimeSessions['codex-local'].sessionId);assert.ok(h.store.data.messages.some(m=>m.runId===run.id&&m.content.includes('运行已中断')));});

test('turn-budget exhaustion preserves a resumable session and reports interruption',async t=>{
 let first=true;
 const h=await fixture(t,async()=>{if(first){first=false;throw Error('Max turns (12) exceeded');}return {content:'Continued successfully'};});
 const started=h.engine.start({threadId:h.thread.id,providerId:'api-profile',content:'Execute',permissionMode:'auto'});
 await eventually(()=>!h.engine.active.has(started.run.id));
 assert.equal(started.run.status,'interrupted');assert.equal(started.run.stopReason,'turn-limit');assert.match(started.run.error,/可在此线程继续/);
 const session=h.calls[0].sessionId;
 await completed(h,{providerId:'api-profile',content:'Continue'});
 assert.equal(h.calls.at(-1).options.sessionId,session);
});

test('native turn-limit codes survive the broker error name and preserve session recovery',async t=>{
 let exhausted=true;
 const h=await fixture(t,async()=>{if(exhausted){exhausted=false;throw Object.assign(Error('Reached maximum number of turns (12)'),{code:'MAX_TURNS_EXCEEDED'});}return {content:'Continued native work'};});
 const {run}=h.engine.start({threadId:h.thread.id,providerId:'claude-local',content:'Execute',permissionMode:'auto'});
 await eventually(()=>!h.engine.active.has(run.id));assert.equal(run.status,'interrupted');assert.equal(run.stopReason,'turn-limit');assert.match(run.error,/可在此线程继续/);
 const session=h.calls[0].sessionId;await completed(h,{providerId:'claude-local',content:'Continue'});assert.equal(h.calls.at(-1).options.sessionId,session);
});

test('ordinary API execution snapshots project budgets and defaults to 128 turns',async t=>{
 const h=await fixture(t,async()=>({content:'Budget checked'}));
 const first=await completed(h,{providerId:'api-profile'});
 assert.equal(h.calls.at(-1).options.maxTurns,128);assert.equal(first.run.executionPolicy.maxContinuations,1);
 h.project.resources.maxRunTurns=7;h.project.resources.maxRunContinuations=2;h.project.resources.runTimeoutMs=14400000;h.project.resources.commandTimeoutMs=600000;
 const next=await completed(h,{providerId:'api-profile'});
 assert.equal(h.calls.at(-1).options.maxTurns,7);assert.equal(h.calls.at(-1).options.maxContinuations,2);
 assert.equal(first.run.executionPolicy.maxModelTurns,256);assert.equal(next.run.executionPolicy.maxModelTurns,21);assert.equal(next.run.executionPolicy.runTimeoutMs,14400000);assert.equal(next.run.executionPolicy.commandTimeoutMs,600000);
 assert.equal(first.run.executionPolicy.maxTurns,128);assert.equal(next.run.executionPolicy.maxTurns,7);
});

test('exhausted model timeouts are resumable interruptions with attempt details',async t=>{
 const h=await fixture(t,async()=>{throw Object.assign(Error('Request timed out.'),{code:'MODEL_REQUEST_TIMEOUT',attempts:3,requestTimeoutMs:1000});});
 const {run}=h.engine.start({threadId:h.thread.id,providerId:'api-profile',content:'Slow model',permissionMode:'auto'});
 await eventually(()=>!h.engine.active.has(run.id));
 assert.equal(run.status,'interrupted');assert.equal(run.stopReason,'model-request-timeout');assert.match(run.error,/已尝试 3 次/);assert.match(run.error,/每次请求时限 1 秒/);
 assert.ok(h.thread.runtimeSessions['api-profile'].sessionId);
});


function previousNamedSession(h,call,{withProfileModel=false}={}) {
  const provider=h.store.get('providers',call.options.providerId),session=h.store.get('threads',call.options.threadId||h.thread.id).runtimeSessions[provider.id];
  const contract={runtime:call.name,workspace:call.options.workspace,...(call.name==='codex-app-server'&&!withProfileModel?{}:{model:provider.model||''}),baseUrl:provider.baseUrl||'',tools:call.tools.map(t=>({name:t.name,description:t.description,parameters:t.parameters}))};
  session.signature=createHash('sha256').update(JSON.stringify(legacyExecutionContract(contract))).digest('hex');
  delete session.toolNamespace;
  if(withProfileModel)delete session.requestedModel;
  h.store.save();return session;
}

for(const [providerId,withProfileModel] of [['codex-local',false],['codex-local',true],['claude-local',false]])test('rename preserves the exact existing '+providerId+' contract and opaque session across restart; prior model field '+withProfileModel,async t=>{
  const h=await fixture(t,async({options})=>{
    const files=await options.executeTool('list_files',{});assert(Array.isArray(files.files));
    return {content:'The existing engineering session continued.'};
  });
  const model='fixture-daidalis-model',baseUrl='https://daidalis.example.test/v1';
  h.store.patch('providers',providerId,{model,baseUrl});
  await completed(h,{providerId});const original=h.calls.at(-1),workspace=h.store.workspace(h.project.id);
  assert(workspace.includes('daidalis'));assert.equal(original.options.model,model);assert.equal(original.options.baseUrl,baseUrl);
  const session=previousNamedSession(h,original,{withProfileModel}),oldSignature=session.signature;
  await h.engine.close();const restarted=h.open();await completed({...h,...restarted},{providerId});
  const resumed=h.calls.at(-1),persisted=restarted.store.get('threads',h.thread.id).runtimeSessions[providerId];
  assert.equal(resumed.options.sessionId,original.sessionId);assert.deepEqual(resumed.options.history,[]);
  assert.equal(resumed.options.workspace,workspace);assert.equal(resumed.options.model,model);assert.equal(resumed.options.baseUrl,baseUrl);
  assert.equal(resumed.options.legacyToolNamespace,legacyToolNamespace);assert.equal(persisted.toolNamespace,legacyToolNamespace);
  assert.notEqual(persisted.signature,oldSignature);assert.equal(restarted.store.get('threads',h.thread.id).runtimeSessionHistory,undefined);
  await completed({...h,...restarted},{providerId});assert.equal(h.calls.at(-1).options.sessionId,original.sessionId);assert.equal(h.calls.at(-1).options.legacyToolNamespace,legacyToolNamespace);
});

for(const providerId of ['codex-local','claude-local'])test('previous-name '+providerId+' session cannot retain coordinator tools after a role change',async t=>{
  const h=await fixture(t,async({options})=>{
    if(options.instructions.includes('Role: worker'))await assert.rejects(options.executeTool('start_thread',{task:'Forbidden escalation'}),/not permitted/);
    return {content:'Current role boundaries preserved.'};
  });
  await completed(h,{providerId});const original=h.calls.at(-1);assert(original.tools.some(t=>t.name==='start_thread'));
  previousNamedSession(h,original);h.thread.kind='worker';h.store.save();
  await completed(h,{providerId});const current=h.calls.at(-1);
  assert.equal(current.options.sessionId,undefined);assert.notEqual(current.sessionId,original.sessionId);
  assert.equal(current.options.legacyToolNamespace,undefined);assert.equal(current.tools.some(t=>t.name==='start_thread'),false);
  assert.equal(h.thread.runtimeSessions[providerId].toolNamespace,'daidalis');assert.equal(h.thread.runtimeSessionHistory.at(-1).sessionId,original.sessionId);
});

for(const [providerId,change] of [['codex-local',{baseUrl:'https://changed.daidalis.example.test/v1'}],['claude-local',{model:'changed-daidalis-model'}]])test('previous-name '+providerId+' signature cannot waive a changed provider contract',async t=>{
  const h=await fixture(t,async()=>({content:'Current provider contract honored.'}));
  await completed(h,{providerId});const original=h.calls.at(-1);previousNamedSession(h,original);
  h.store.patch('providers',providerId,change);await completed(h,{providerId});
  assert.equal(h.calls.at(-1).options.sessionId,undefined);assert.equal(h.calls.at(-1).options.legacyToolNamespace,undefined);
  assert.equal(h.thread.runtimeSessionHistory.at(-1).sessionId,original.sessionId);
});

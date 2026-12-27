'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../src/db');
const {createDependencyHealth,renderMetrics}=require('../src/http');
const {selectMetrics}=require('../src/sharded-edge');
const {modelFailureDetails}=require('../src/model-failure');
const {eventForFailure,feishuPayload,wecomPayload}=require('../src/notification');

test('persisted reviewer failure evidence passes through dependency health and edge metrics',async()=>{
  const store=new Store(':memory:');
  try{
    const jobId=store.enqueue({projectId:7,mrIid:8,trigger:'open',dedupeKey:'health'});
    const start=role=>store.modelCalls.begin({jobId,attempt:1,role,provider:'openai',model:'default',estimatedTokens:10});
    const gitlab={getVersion:async()=>({version:'14.6.1'}),health:()=>({circuit:'closed'})};
    const getHealth=createDependencyHealth({config:{},store,gitlab});
    assert.equal((await getHealth()).model.state,'unknown');
    store.modelCalls.finish(start('reviewer'),{usageKnown:true,usage:{inputTokens:5,outputTokens:2}});
    store.modelCalls.finish(start('reviewer'),{failed:true,errorCode:'ECODEX_AUTH'});
    store.modelCalls.finish(start('reviewer'),{failed:true,errorCode:'ECANCELLED'});
    store.modelCalls.finish(start('shadow:reviewer'),{usageKnown:true,usage:{inputTokens:5,outputTokens:2}});
    const health=await getHealth();
    assert.equal(health.status,'degraded');assert.equal(health.gitlab.reachable,true);
    assert.deepEqual({...health.model,lastSuccessTimestampSeconds:0},
      {state:'degraded',attempts:2,failures:1,authFailures:1,consecutiveFailures:1,lastSuccessTimestampSeconds:0});
    assert.ok(health.model.lastSuccessTimestampSeconds>0);
    const metrics=renderMetrics(store,{config:{gitlabProjectAllowlist:new Set([7])},workers:[],active:new Map()},null,null,null,Date.now());
    assert.ok(selectMetrics(metrics,'tenant').includes('codex_review_instance_model_reviewer_auth_failures_one_hour{instance="tenant"} 1'));
    store.modelCalls.finish(start('reviewer'),{});
    assert.equal((await getHealth()).model.consecutiveFailures,0);
    assert.equal((await getHealth()).status,'healthy');
  }finally{store.close();}
});

test('model failure cards carry diagnostics without process messages or zero finding totals',()=>{
  const details=modelFailureDetails(Object.assign(new Error('PRIVATE_CLI_MESSAGE'),{code:1}),false);
  const event=eventForFailure({project_id:7,mr_iid:30,trace_id:'b'.repeat(32)},'EMODELCALLUNCERTAIN',details);
  assert.deepEqual(details,{phase:'model',category:'process_exit',code:'ECODEX_PROCESS_EXIT',exitCode:1,usageKnown:false});
  const feishu=JSON.stringify(feishuPayload(event)),wecom=JSON.stringify(wecomPayload(event));
  for(const payload of [feishu,wecom]){
    assert.match(payload,/模型调用失败/);assert.match(payload,/退出码 1/);
    assert.doesNotMatch(payload,/PRIVATE_CLI_MESSAGE|Critical 0|C0 H0/);
  }
  assert.match(feishu,/Trace: b{32}/);
});

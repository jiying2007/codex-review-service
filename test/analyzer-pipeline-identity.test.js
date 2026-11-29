'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {resolveEvidencePipeline,collectAnalyzerReports}=require('../src/quality');
const head='a'.repeat(40),other='b'.repeat(40);
const base={project_id:7,source_project_id:7,diff_refs:{head_sha:head},sha:head};
const spec={format:'gitleaks-json',job:'security',path:'fixture.json',required:true,maxBytes:4096};
const artifact=JSON.stringify([{File:'a.c',StartLine:1,RuleID:'fixture',Description:'Fixture finding'}]);
const exact={id:11,project_id:7,sha:head};

test('only an explicitly bound MR head pipeline can directly authorize analyzer reads',async()=>{
  let reads=0;
  const gl={listProjectPipelines:async()=>{reads++;throw Error('direct binding must not enumerate');}};
  assert.deepEqual(await resolveEvidencePipeline(gl,{...base,head_pipeline:exact}),{projectId:7,pipelineId:11});
  assert.equal(reads,0);
  for(const pipeline of [
    {id:11,sha:head},{id:11,project_id:7},{id:11},
    {...exact,project_id:8},{...exact,sha:other},{...exact,id:'11.0'}
  ])assert.deepEqual(await resolveEvidencePipeline({}, {...base,head_pipeline:pipeline}),{projectId:7,pipelineId:null});
  assert.equal((await resolveEvidencePipeline({}, {...base,source_project_id:undefined,head_pipeline:exact})).pipelineId,null);
  assert.equal((await resolveEvidencePipeline({}, {...base,sha:other,head_pipeline:exact})).pipelineId,null);
});

test('scoped complete exact-SHA enumeration can recover an incomplete head reference without guessing',async()=>{
  let rows=[{id:11,sha:head},{id:10,sha:other}],complete=true;
  const calls=[];
  const gl={listProjectPipelines:async(projectId,query)=>{calls.push([projectId,query]);return{complete,items:rows};}};
  const mr={...base,head_pipeline:{id:11}};
  assert.deepEqual(await resolveEvidencePipeline(gl,mr),{projectId:7,pipelineId:11});
  assert.deepEqual(calls,[[7,{sha:head}]]);
  rows=[{id:10,sha:head},{id:11,sha:head}];
  assert.equal((await resolveEvidencePipeline(gl,mr)).pipelineId,11);
  assert.equal((await resolveEvidencePipeline(gl,base)).pipelineId,null);
  rows=[{id:11,sha:head,project_id:8}];
  assert.equal((await resolveEvidencePipeline(gl,mr)).pipelineId,null);
  rows=[{id:11,sha:head}];complete=false;
  assert.equal((await resolveEvidencePipeline(gl,mr)).pipelineId,null);
});

test('contradictory job identities or duplicates are refused before any artifact request',async()=>{
  const mr={...base,head_pipeline:exact};
  for(const items of [
    [{id:9,name:'security',pipeline:{id:12}}],
    [{id:9,name:'security',pipeline:{id:11,sha:other}}],
    [{id:9,name:'security',pipeline:{id:11,project_id:8}}],
    [{id:9,name:'security',commit:{id:other}}],
    [{id:9,name:'security',project_id:8}],
    [{id:'9e0',name:'security'}],
    [{id:9,name:'security'},{id:9,name:'security'}],
    null
  ]){
    let reads=0;
    const gl={listPipelineJobs:async()=>({complete:true,items}),getJobArtifactFile:async()=>{reads++;return artifact;}};
    await assert.rejects(collectAnalyzerReports(gl,mr,{analyzerReports:[spec]}),{code:'EANALYZERJOBS'});
    const optional=await collectAnalyzerReports(gl,mr,{analyzerReports:[{...spec,required:false}]});
    assert.equal(optional.complete,false);assert.equal(optional.findings.length,0);
    assert.equal(reads,0);
  }
});

test('a valid scoped analyzer job still delivers a real normalized report; optional absence is degraded',async()=>{
  const calls=[];
  let report=artifact;
  const gl={listPipelineJobs:async(project,pipeline)=>{
    calls.push(['jobs',project,pipeline]);
    return{complete:true,items:[{id:9,name:'security',pipeline:{id:11,project_id:7,sha:head},commit:{id:head}}]};
  },getJobArtifactFile:async(project,job,file)=>{calls.push(['artifact',project,job,file]);return report;}};
  const mr={...base,head_pipeline:exact};
  const result=await collectAnalyzerReports(gl,mr,{analyzerReports:[spec]});
  assert.equal(result.complete,true);assert.equal(result.findings.length,1);
  assert.deepEqual(calls,[['jobs',7,11],['artifact',7,9,'fixture.json']]);
  report=null;
  const optional=await collectAnalyzerReports(gl,mr,{analyzerReports:[{...spec,required:false}]});
  assert.equal(optional.complete,false);
  await assert.rejects(collectAnalyzerReports(gl,mr,{analyzerReports:[spec]}),{code:'EANALYZERMISSING'});
});

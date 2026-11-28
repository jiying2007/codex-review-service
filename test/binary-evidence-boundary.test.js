'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {classifyProviderDiffFile,binaryProviderPaths}=require('../src/gitlab-diff');
const {buildSnapshot,buildPrompt}=require('../src/review');
const {collectImpact,collectServiceQualityEvidence,unifiedDiffText,qualityContextForChunk}=require('../src/quality');
const {buildReviewContext}=require('../src/context');
const {GitLabClient}=require('../src/gitlab');

const head='a'.repeat(40),start='b'.repeat(40);
const mr={project_id:7,source_project_id:7,target_project_id:7,iid:9,diff_refs:{start_sha:start,head_sha:head,base_sha:start}};
const policy={language:'en',maxDiffBytes:32768,maxReviewChunks:8,skipGeneratedFiles:false,blockUnreviewableFiles:false};
const sentinel='PRIVATE_BINARY_EVIDENCE_FIXTURE';
const renamed={old_path:'firmware/image.BIN',new_path:'firmware/image.txt',renamed_file:true,
  diff:'@@ -1 +1 @@\n-'+sentinel+'-before\n+'+sentinel+'-after'};
const marker={old_path:'assets/opaque.dat',new_path:'assets/opaque.dat',diff:'Binary files a/assets/opaque.dat and b/assets/opaque.dat differ'};
const source={old_path:'src/main.c',new_path:'src/main.c',diff:'@@ -1,2 +1,2 @@\n #include "firmware/image.txt"\n-return 0;\n+return 1;'};
const data={complete:true,items:[renamed,marker,source]};

test('provider binary classification preserves both endpoint identities and native markers',()=>{
  assert.equal(classifyProviderDiffFile(renamed),'binary');
  assert.equal(classifyProviderDiffFile({...renamed,old_path:'image.txt',new_path:'image.BIN'}),'binary');
  assert.equal(classifyProviderDiffFile(marker),'binary');
  assert.equal(classifyProviderDiffFile({old_path:'opaque',new_path:'opaque',diff:'GIT binary patch\nliteral 3\nabc'}),'binary');
  assert.equal(classifyProviderDiffFile({old_path:'a.c',new_path:'b.c',diff:'@@ -1 +1 @@\n-GIT binary patch\n+Binary files a and b differ'}),'source');
  assert.deepEqual([...binaryProviderPaths(data.items)].sort(),['assets/opaque.dat','firmware/image.BIN','firmware/image.txt']);
});

test('binary provider entries are advisory or blocked by existing policy but never scheduled as source',()=>{
  const snapshot=buildSnapshot(mr,data,policy);
  assert.equal(snapshot.coverageComplete,true);
  assert.deepEqual(snapshot.advisories,['firmware/image.txt:binary_file','assets/opaque.dat:binary_file']);
  assert.equal(snapshot.coverageLedger.reviewableFiles,1);
  assert.equal(snapshot.coverageLedger.unscheduledChangedLines,0);
  for(const file of snapshot.files.filter(f=>f.coreKind==='binary')){
    assert.equal(file.skipped,true);
    assert.equal(file.coverageState,'unreviewable');
    assert.equal(file.diff,'');
  }
  assert.deepEqual(snapshot.chunks.flatMap(c=>c.files.map(f=>f.path)),['src/main.c']);
  assert.doesNotMatch(snapshot.chunks.map(c=>c.diffText).join('\n'),new RegExp(sentinel));
  const blocked=buildSnapshot(mr,data,{...policy,blockUnreviewableFiles:true});
  assert.equal(blocked.coverageComplete,false);
  assert.ok(blocked.coverageGaps.includes('firmware/image.txt:binary_file'));
  assert.ok(blocked.coverageGaps.includes('assets/opaque.dat:binary_file'));
});

test('quality collection cannot re-read or deliver a renamed binary through impact evidence',async()=>{
  const calls=[];
  const gitlab={
    async listRepositoryTree(){return{complete:true,items:[
      {type:'blob',path:'firmware/image.txt'},
      {type:'blob',path:'firmware/image.BIN'},
      {type:'blob',path:'assets/opaque.dat'},
      {type:'blob',path:'src/main.c'}
    ]};},
    async getRepositoryFileRaw(_project,path,ref){
      calls.push({path,ref});
      return path==='src/main.c'?'int main(void){return 1;}':sentinel;
    }
  };
  assert.doesNotMatch(unifiedDiffText(data),new RegExp(sentinel));
  const impact=await collectImpact(gitlab,mr,data,{impactDepth:1,maxImpactFiles:8});
  assert.ok(calls.some(call=>call.path==='src/main.c'));
  assert.ok(calls.every(call=>call.path==='src/main.c'&&call.ref===head));
  assert.doesNotMatch(JSON.stringify(impact),new RegExp(sentinel));
  const evidence=await collectServiceQualityEvidence(gitlab,mr,data,{reviewProfile:'embedded-mcu',analyzerReports:[],testImpactEnabled:false});
  const snapshot=buildSnapshot(mr,data,policy);
  for(const chunk of snapshot.chunks){
    const quality=qualityContextForChunk(evidence,chunk);
    const prompt=buildPrompt(snapshot,chunk,policy,{blocks:quality.blocks});
    assert.doesNotMatch(prompt,new RegExp(sentinel));
    assert.match(prompt,/return 1;/);
  }
  assert.ok(calls.every(call=>call.path==='src/main.c'));
});

test('raw supplemental context refuses non-text bytes instead of emitting an excerpt',async()=>{
  const chunk={files:[{path:'src/main.c',old_path:'src/main.c',new_path:'src/main.c',changedLines:{old:[1],new:[1]}}]};
  const gitlab={async getRepositoryFileRaw(){return '\0'+sentinel;}};
  const context=await buildReviewContext(gitlab,mr,chunk,{contextEnabled:true,maxContextBytes:4096,maxContextFiles:4,contextLines:3});
  assert.equal(context.complete,false);
  assert.equal(context.blocks.length,0);
  assert.deepEqual(context.omitted.map(item=>item.reason),['context_not_text','context_not_text']);
  assert.doesNotMatch(JSON.stringify(context),new RegExp(sentinel));
});

test('classic empty-diff fallback avoids raw requests for known binary paths',async()=>{
  let calls=0;
  const input={profile:'classic',complete:true,overflow:false,items:[{old_path:'firmware/image.BIN',new_path:'firmware/image.BIN',diff:''}]};
  const client={async getRepositoryFileRaw(){calls++;throw Error('binary fallback must not fetch');}};
  const result=await GitLabClient.prototype.recoverClassicEmptyDiffs.call(client,7,mr,input,4096);
  assert.equal(calls,0);
  assert.deepEqual(result.items,input.items);
});

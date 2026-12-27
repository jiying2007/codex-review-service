'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const{GitLabClient,discussionResolved,nextPageFromHeaders,CircuitBreaker}=require('../src/gitlab');
const{selectGitLabCapabilities}=require('../src/gitlab-capabilities');
function config(overrides={}){return{gitlabApiUrl:'https://gitlab.example.test/api/v4',gitlabToken:'token',statusName:'codex-review',statusTargetUrl:'',gitlabRequestTimeoutMs:1000,gitlabMaxPages:3,gitlabStatusRetries:2,gitlabRequestsPerSecond:1000,gitlabCircuitFailureThreshold:2,gitlabCircuitResetMs:1000,bindStatusPipeline:true,...overrides};}

test('capability profile selects diff and webhook contracts',()=>{const v146=selectGitLabCapabilities('14.6.1'),v156=selectGitLabCapabilities('15.6.9'),v157=selectGitLabCapabilities('15.7.0'),v190=selectGitLabCapabilities('19.0.9'),v191=selectGitLabCapabilities('19.1.0');assert.equal(v146.profile,'classic');assert.equal(v146.webhookAuth,'classic-token');assert.equal(v146.webhookReplayWindow,false);assert.equal(v156.profile,'classic');assert.equal(v157.profile,'modern');assert.equal(v157.webhookAuth,'classic-token');assert.equal(v190.webhookAuth,'classic-token');assert.equal(v191.profile,'modern');assert.equal(v191.webhookAuth,'standard-hmac');assert.equal(v191.webhookReplayWindow,true);assert.throws(()=>selectGitLabCapabilities('14.6.0'),error=>error.code==='EGITLABVERSION');});

test('modern diff pagination follows X-Next-Page and reports completeness',async()=>{const old=global.fetch,pages=[];global.fetch=async url=>{const parsed=new URL(url);if(parsed.pathname.endsWith('/version'))return new Response(JSON.stringify({version:'19.3.0'}),{status:200});const page=parsed.searchParams.get('page');pages.push(page);return new Response(JSON.stringify(page==='1'?[{id:1}]:[{id:2}]),{status:200,headers:page==='1'?{'x-next-page':'2'}:{}});};try{const result=await new GitLabClient(config()).listMergeRequestDiffs(1,2);assert.deepEqual(pages,['1','2']);assert.equal(result.complete,true);assert.equal(result.profile,'modern');assert.equal(result.items.length,2);}finally{global.fetch=old;}});

test('classic diff uses changes endpoint and requires explicit overflow false',async()=>{const old=global.fetch,paths=[];global.fetch=async url=>{const parsed=new URL(url);paths.push(parsed.pathname);if(parsed.pathname.endsWith('/version'))return new Response(JSON.stringify({version:'14.6.1'}),{status:200});if(parsed.pathname.endsWith('/changes'))return new Response(JSON.stringify({overflow:false,changes:[{new_path:'a.txt'}]}),{status:200});throw new Error('unexpected');};try{const result=await new GitLabClient(config()).listMergeRequestDiffs(1,2);assert.equal(result.profile,'classic');assert.equal(result.complete,true);assert.equal(result.overflow,false);assert.equal(result.items[0].new_path,'a.txt');assert.ok(paths.some(path=>path.endsWith('/changes')));assert.ok(!paths.some(path=>path.endsWith('/diffs')));}finally{global.fetch=old;}});

test('classic empty diff recovers only same-snapshot bounded text through raw files',async()=>{const client=new GitLabClient(config());client.getRepositoryFileRaw=async(_project,path,ref)=>ref==='a'.repeat(40)?'one\ntwo\n':'one\nTWO\n';const mr={sha:'b'.repeat(40),diff_refs:{base_sha:'a'.repeat(40),start_sha:'a'.repeat(40),head_sha:'b'.repeat(40)},items:[]},input={profile:'classic',complete:true,overflow:false,items:[{old_path:'src/a.c',new_path:'src/a.c',diff:'',too_large:false,collapsed:false,generated_file:false},{old_path:'src/b.c',new_path:'src/b.c',diff:'',generated_file:true}]},result=await client.recoverDiffs(7,mr,input,4096);assert.match(result.items[0].diff,/^-two$/m);assert.equal(result.items[0].raw_diff_fallback.status,'available');assert.equal(result.items[0].raw_diff_fallback.diffText,undefined);assert.equal(result.items[1].diff,'');assert.equal(result.items[1].raw_diff_fallback,undefined);});

test('classic raw fallback keeps coverage fail-closed when raw files are missing or oversized',async()=>{const client=new GitLabClient(config());client.getRepositoryFileRaw=async()=>null;const mr={sha:'b'.repeat(40),diff_refs:{base_sha:'a'.repeat(40),start_sha:'a'.repeat(40),head_sha:'b'.repeat(40)}},input={profile:'classic',complete:true,overflow:false,items:[{old_path:'src/a.c',new_path:'src/a.c',diff:''}]},result=await client.recoverDiffs(7,mr,input,4096);assert.equal(result.items[0].diff,'');assert.equal(result.items[0].raw_diff_fallback.status,'missing');});

test('classic diff overflow fails closed',async()=>{const old=global.fetch;global.fetch=async url=>{const parsed=new URL(url);if(parsed.pathname.endsWith('/version'))return new Response(JSON.stringify({version:'14.6.1'}),{status:200});return new Response(JSON.stringify({overflow:true,changes:[{new_path:'a.txt'}]}),{status:200});};try{const client=new GitLabClient(config()),diffs=await client.listMergeRequestDiffs(1,2),coverage=await client.validateMergeRequestDiffCoverage(1,2,{},diffs);assert.equal(diffs.complete,false);assert.equal(coverage.complete,false);assert.equal(coverage.reason,'changes_overflow_or_unknown');}finally{global.fetch=old;}});

test('classic diff missing overflow signal fails closed',async()=>{const old=global.fetch;global.fetch=async url=>{const parsed=new URL(url);if(parsed.pathname.endsWith('/version'))return new Response(JSON.stringify({version:'14.6.1'}),{status:200});return new Response(JSON.stringify({changes:[{new_path:'a.txt'}]}),{status:200});};try{const result=await new GitLabClient(config()).listMergeRequestDiffs(1,2);assert.equal(result.complete,false);assert.equal(result.overflow,null);}finally{global.fetch=old;}});

test('pagination falls back to RFC Link rel=next',async()=>{const old=global.fetch,pages=[];global.fetch=async url=>{const page=new URL(url).searchParams.get('page');pages.push(page);const headers=page==='1'?{link:'<https://gitlab.example.test/api/v4/items?page=2&per_page=100>; rel="next"'}:{};return new Response(JSON.stringify([{id:Number(page)}]),{status:200,headers});};try{const result=await new GitLabClient(config()).paginated('/items');assert.deepEqual(pages,['1','2']);assert.equal(result.complete,true);}finally{global.fetch=old;}});

test('invalid pagination pointer fails closed',()=>{assert.equal(nextPageFromHeaders(new Headers({'x-next-page':'1'}),1),null);});

test('modern diff version metadata detects hard-limit truncation',async()=>{const old=global.fetch;global.fetch=async url=>{if(new URL(url).pathname.endsWith('/versions'))return new Response(JSON.stringify([{base_commit_sha:'b',start_commit_sha:'s',head_commit_sha:'h',state:'collected',real_size:'3'}]),{status:200});throw new Error('unexpected');};try{const result=await new GitLabClient(config()).validateMergeRequestDiffCoverage(1,2,{diff_refs:{base_sha:'b',start_sha:'s',head_sha:'h'}},{complete:true,items:[{},{}],profile:'modern'});assert.equal(result.complete,false);assert.equal(result.reason,'diff_version_size_mismatch');}finally{global.fetch=old;}});

test('modern diff version metadata confirms complete coverage',async()=>{const old=global.fetch;global.fetch=async()=>new Response(JSON.stringify([{base_commit_sha:'b',start_commit_sha:'s',head_commit_sha:'h',state:'collected',real_size:'2'}]),{status:200});try{const result=await new GitLabClient(config()).validateMergeRequestDiffCoverage(1,2,{diff_refs:{base_sha:'b',start_sha:'s',head_sha:'h'}},{complete:true,items:[{},{}],profile:'modern'});assert.equal(result.complete,true);assert.equal(result.realSize,2);assert.equal(result.profile,'modern');}finally{global.fetch=old;}});

test('commit status includes ref and exact pipeline_id',async()=>{const old=global.fetch;let requestUrl='';global.fetch=async url=>(requestUrl=String(url),new Response('{}',{status:201}));try{await new GitLabClient(config()).setCommitStatus(1,'abc','success','ok','feat/test',42);const url=new URL(requestUrl);assert.equal(url.searchParams.get('ref'),'feat/test');assert.equal(url.searchParams.get('pipeline_id'),'42');}finally{global.fetch=old;}});

test('head_pipeline is preferred for source-project status binding',async()=>{const client=new GitLabClient(config());const pipeline=await client.resolveStatusPipeline(99,7,2,'abc','feat',{head_pipeline:{id:123,project_id:99,sha:'abc'}});assert.equal(pipeline,123);});

test('project pipeline lookup binds fork source SHA when head_pipeline is absent',async()=>{const old=global.fetch;global.fetch=async url=>{const parsed=new URL(url);assert.match(parsed.pathname,/\/projects\/99\/pipelines$/);return new Response(JSON.stringify([{id:77,sha:'abc'}]),{status:200});};try{const pipeline=await new GitLabClient(config()).resolveStatusPipeline(99,7,2,'abc','feat',{});assert.equal(pipeline,77);}finally{global.fetch=old;}});

test('circuit breaker opens only after transient failures and resets after window',()=>{const breaker=new CircuitBreaker(2,10);breaker.failure({code:'EGITLABHTTP',status:403});assert.equal(breaker.state(),'closed');breaker.failure({code:'EGITLABHTTP',status:503});assert.equal(breaker.state(),'closed');breaker.failure({code:'EGITLABNETWORK'});assert.equal(breaker.state(),'open');assert.throws(()=>breaker.before(),error=>error.code==='EGITLABCIRCUIT');});

test('discussion resolved state reads resolvable note',()=>{assert.equal(discussionResolved({notes:[{resolvable:false},{resolvable:true,resolved:true}]}),true);assert.equal(discussionResolved({notes:[{resolvable:true,resolved:false}]}),false);assert.equal(discussionResolved(null),null);});
test('finding lookup prefers the unresolved discussion on the exact current diff position',async()=>{const client=new GitLabClient(config()),fingerprint='a'.repeat(64),marker=`<!-- codex-review-service:finding:${fingerprint} -->`,position={base_sha:'b',start_sha:'s',head_sha:'h'};client.listDiscussions=async()=>({complete:true,items:[{id:'stale',notes:[{body:marker,resolvable:true,resolved:false,position:{base_sha:'old',start_sha:'old',head_sha:'old'}}]},{id:'resolved-current',notes:[{body:marker,resolvable:true,resolved:true,position}]},{id:'open-current',notes:[{body:marker,resolvable:true,resolved:false,position}]}]});assert.equal((await client.findDiscussionByFingerprint(1,2,fingerprint,position)).id,'open-current');});


test('GitLab response byte ceiling rejects oversized streamed bodies',async()=>{const old=global.fetch,chunk=new Uint8Array(5*1024*1024);global.fetch=async()=>new Response(new ReadableStream({start(controller){controller.enqueue(chunk);controller.enqueue(chunk);controller.close();}}),{status:200,headers:{'content-type':'application/json'}});try{await assert.rejects(()=>new GitLabClient(config()).request('GET','/oversized'),error=>error.code==='EGITLABOUTPUT'&&error.maxBytes===8*1024*1024);}finally{global.fetch=old;}});

test('modern recovery uses base and head on their own projects and restores collapsed text',async()=>{
 const client=new GitLabClient(config()),calls=[];
 const base='a'.repeat(40),start='b'.repeat(40),head='c'.repeat(40);
 client.getRepositoryFileRaw=async(project,path,ref)=>{calls.push([project,path,ref]);return ref===base?'old\n':'new\n';};
 const input={profile:'modern',complete:true,items:[{old_path:'src/a.c',new_path:'src/b.c',renamed_file:true,collapsed:true,diff:''}]};
 const result=await client.recoverDiffs(7,{source_project_id:8,target_project_id:7,diff_refs:{base_sha:base,start_sha:start,head_sha:head}},input,4096);
 assert.deepEqual(calls,[[7,'src/a.c',base],[8,'src/b.c',head]]);assert.equal(result.items[0].collapsed,false);assert.match(result.items[0].diff,/^-old$/m);assert.equal(result.items[0].raw_diff_fallback.baseSha,base);
});
test('unknown file enumeration and failed reads remain incomplete',async()=>{
 const client=new GitLabClient(config());client.getRepositoryFileRaw=async()=>null;
 const result=await client.recoverDiffs(7,{diff_refs:{base_sha:'a'.repeat(40),start_sha:'b'.repeat(40),head_sha:'c'.repeat(40)}},{profile:'modern',complete:false,items:[{old_path:'a.c',new_path:'a.c',too_large:true,diff:''}]},4096);
 assert.equal(result.complete,false);assert.equal(result.items[0].too_large,true);assert.equal(result.items[0].raw_diff_fallback.status,'missing');
});

test('modern incomplete enumeration is replaced only by an exact collected fixed version',async()=>{
 const client=new GitLabClient(config()),base='a'.repeat(40),start='b'.repeat(40),head='c'.repeat(40),mr={iid:9,diff_refs:{base_sha:base,start_sha:start,head_sha:head}};
 const known={old_path:'a.c',new_path:'a.c',diff:'@@ -1 +1 @@\n-a\n+b'},other={old_path:'b.c',new_path:'b.c',diff:'@@ -1 +1 @@\n-x\n+y'},v={id:42,base_commit_sha:base,start_commit_sha:start,head_commit_sha:head,state:'collected',real_size:'2'};
 client.listMergeRequestVersions=async()=>({complete:true,items:[v]});
 client.request=async(method,path)=>{assert.equal(method,'GET');assert.match(path,/\/versions\/42$/);return{data:{...v,diffs:[known,other]}};};
 const input={profile:'modern',complete:false,items:[known]},result=await client.recoverDiffs(7,mr,input,4096);
 assert.equal(result.complete,true);assert.equal(result.items.length,2);
 client.request=async()=>({data:{...v,head_commit_sha:'d'.repeat(40),diffs:[known,other]}});
 assert.equal((await client.recoverDiffs(7,mr,input,4096)).complete,false);
});

test('classic complete enumeration with 142 blank diffs uses one exact raw batch and preserves available rows',async()=>{
 const client=new GitLabClient(config()),refs={base_sha:'a'.repeat(40),start_sha:'b'.repeat(40),head_sha:'c'.repeat(40)};
 const valid='@@ -1 +1 @@\n-old\n+new';
 const items=Array.from({length:143},(_,index)=>({old_path:`src/${index}.c`,new_path:`src/${index}.c`,diff:index===0?valid:''}));
 let requests=0,rawReads=0;
 client.request=async(method,path,options)=>{
   requests++;
   assert.equal(method,'GET');assert.match(path,/\/changes$/);assert.equal(options.query.access_raw_diffs,true);
   return{data:{overflow:false,diff_refs:refs,changes:items.map((row,index)=>({...row,diff:index===0?'':valid}))}};
 };
 client.getRepositoryFileRaw=async()=>{rawReads++;return null;};
 const result=await client.recoverDiffs(7,{iid:42,diff_refs:refs},{profile:'classic',complete:true,overflow:false,items},4096);
 assert.equal(requests,1);assert.equal(rawReads,0);
 assert.equal(result.items.length,143);assert.equal(result.items[0].diff,valid);
 assert.equal(result.items.filter(row=>row.raw_diff_fallback?.source==='gitlab-classic-raw-diffs').length,142);
});

test('classic raw batch rejects a different file manifest even when refs and count match',async()=>{
 const client=new GitLabClient(config()),refs={base_sha:'a'.repeat(40),start_sha:'b'.repeat(40),head_sha:'c'.repeat(40)};
 const items=['a.c','b.c'].map(path=>({old_path:path,new_path:path,diff:''}));
 client.request=async()=>({data:{overflow:false,diff_refs:refs,changes:[items[0],{old_path:'c.c',new_path:'c.c',diff:'@@ -1 +1 @@\n-a\n+b'}]}});
 client.getRepositoryFileRaw=async()=>null;
 const result=await client.recoverDiffs(7,{iid:17,diff_refs:refs},{profile:'classic',complete:true,overflow:false,items},4096);
 assert.deepEqual(result.items.map(row=>[row.new_path,row.raw_diff_fallback.status]),[['a.c','missing'],['b.c','missing']]);
});

test('verified empty files, new and deleted text are not confused with unknown source',async()=>{
 const client=new GitLabClient(config()),base='a'.repeat(40),start='b'.repeat(40),head='c'.repeat(40);
 const mr={diff_refs:{base_sha:base,start_sha:start,head_sha:head}};
 client.getRepositoryFileRaw=async(_id,path)=>path==='empty.c'?'':'line\n';
 const result=await client.recoverDiffs(1,mr,{profile:'modern',complete:true,items:[{old_path:'empty.c',new_path:'empty.c',new_file:true,diff:''},{old_path:'new.c',new_path:'new.c',new_file:true,diff:''},{old_path:'deleted.c',new_path:'deleted.c',deleted_file:true,diff:''}]},4096);
 assert.equal(result.items[0].raw_diff_fallback.status,'verified_empty_file');assert.match(result.items[1].diff,/^\+line$/m);assert.match(result.items[2].diff,/^-line$/m);
});

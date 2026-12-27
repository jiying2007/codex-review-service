'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {runAdmin}=require('../src/multi-gitlab-admin');
const {contract}=require('../src/product-contract');

test('multi admin selects one SQLite/config identity and never passes a secret in argv',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'multi-admin-'));
  try{
    const defs=['legacy','sensor'].map((id,index)=>{
      const configFile=path.join(dir,id+'.json'),api=path.join(dir,id+'.api'),
        hook=path.join(dir,id+'.hook');
      fs.writeFileSync(api,'api-'+id,{mode:0o600});
      fs.writeFileSync(hook,'whsec_'+Buffer.alloc(32,index+20).toString('base64'),{mode:0o600});
      const origin=index?'http://192.168.2.50':'http://192.168.1.4';
      const cfg=JSON.parse(fs.readFileSync(
        path.join(__dirname,'../deploy/docker/config.example.json'),'utf8'));
      cfg.server.dataDir=path.join(dir,id+'-data');
      cfg.gitlab.baseUrl=origin;
      cfg.gitlab.projects=[113];
      cfg.gitlab.groups=[];
      cfg.webhook.expectedInstance=origin;
      cfg.codex.home=path.join(dir,id+'-home');
      fs.writeFileSync(configFile,JSON.stringify(cfg),{mode:0o600});
      return{id,configFile,homeDir:path.join(dir,id+'-home'),
        secretFiles:{GITLAB_API_TOKEN_FILE:api,GITLAB_WEBHOOK_SIGNING_TOKEN_FILE:hook}};
    });
    const manifest=path.join(dir,'multi.json');
    fs.writeFileSync(manifest,JSON.stringify({schemaVersion:2,
      server:{host:'127.0.0.1',port:8787,
        sharedProcessTrustAcknowledged:true},instances:defs}),{mode:0o600});
    const seen=[];
    const fake=(program,args,options)=>{seen.push({program,args,options});return{status:0};};
    const inspect=()=>({schemaVersion:contract.databaseSchemaVersion,integrity:true,drained:false});
    assert.equal(runAdmin({manifestFile:manifest,id:'sensor',args:['db-check'],spawnImpl:fake,inspectImpl:inspect}),0);
    assert.equal(runAdmin({manifestFile:manifest,id:'legacy',args:['status'],spawnImpl:fake,inspectImpl:inspect}),0);
    assert.equal(seen.length,2);
    assert.equal(seen[0].options.env.CODEX_REVIEW_CONFIG_FILE,defs[1].configFile);
    assert.equal(seen[1].options.env.CODEX_REVIEW_CONFIG_FILE,defs[0].configFile);
    assert.notEqual(seen[0].options.env.HOME,seen[1].options.env.HOME);
    assert.equal(seen[0].options.shell,false);
    assert.equal(seen[0].options.env.GITLAB_API_TOKEN,undefined);
    assert.equal(seen[0].options.env.OPENAI_API_KEY,undefined);
    assert.ok(!JSON.stringify(seen.map(x=>x.args)).includes('api-sensor'));
    assert.throws(()=>runAdmin({manifestFile:manifest,id:'unknown',args:['status'],spawnImpl:fake,inspectImpl:inspect}),/Unknown GitLab instance/);
    assert.throws(()=>runAdmin({manifestFile:manifest,id:'sensor',args:[],spawnImpl:fake,inspectImpl:inspect}),/command is required/);
    assert.throws(()=>runAdmin({manifestFile:manifest,id:'sensor',args:['../bad'],spawnImpl:fake,inspectImpl:inspect}),/Invalid admin command/);
    assert.equal(seen.length,2,'unknown GitLab must not spawn a host admin operation');
    for(const bad of [
      {schemaVersion:9,integrity:true},
      {schemaVersion:10,integrity:true},
      {schemaVersion:contract.databaseSchemaVersion,integrity:false},
      {schemaVersion:null,integrity:false,code:'EDBMISSING'}
    ]){
      assert.throws(()=>runAdmin({manifestFile:manifest,id:'sensor',args:['db-check'],
        spawnImpl:fake,inspectImpl:()=>bad}),error=>error?.code==='EMULTIDBPREP',
        'admin cannot accidentally auto-upgrade a legacy or corrupt tenant database');
      assert.equal(seen.length,2,'rejected admin must never spawn Store()');
    }
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
